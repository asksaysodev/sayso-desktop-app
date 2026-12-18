// WebSocket Client for Audio Streaming
// Handles WebSocket connections to backend for audio streaming

const WebSocket = require('ws');
const EventEmitter = require('events');
const { getWebSocketUrl, CONNECTION_CONFIG, STREAMING_ENDPOINTS } = require('./streamingConfig');
const { reportStreamingError, streamingErrorCode } = require('./streamingSentry');

// Rises with every socket this app opens, across clients and reconnects: a session never
// outlives the process, so a higher number is always the newer attempt.
let lastDial = 0;

/**
 * WebSocketClient - Manages WebSocket connection for audio streaming
 * 
 * Handles:
 * - Connection lifecycle (connect, disconnect, reconnect)
 * - Authentication via query params (token + sessionId)
 * - Binary audio data transmission
 * - Connection state management
 * - Event emission for connection events
 */
class WebSocketClient extends EventEmitter {
  /**
   * @param {string} speaker - 'user' | 'prospect' (for logging)
   * @param {string} endpoint - WebSocket endpoint path (e.g., '/cue/stream/user')
   * @param {Object} options - Configuration options
   * @param {string} options.token - Supabase JWT token for authentication
   * @param {string} options.sessionId - Session ID from backend endpoint
   * @param {Function} options.onConnected - Callback when connected
   * @param {Function} options.onDisconnected - Callback when disconnected
   * @param {Function} options.onError - Callback on error
   * @param {Function} options.onReconnecting - Callback when reconnecting
   */
  constructor(speaker, endpoint, options = {}) {
    super();
    
    this.speaker = speaker;
    this.endpoint = endpoint;
    this.token = options.token || null;
    this.sessionId = options.sessionId || null;
    
    // Connection state
    this.ws = null; // the open socket; attempts still opening are in _dialing
    this._dialing = new Set();
    /** Sockets the current or last connection attempt needed: 2 when the first one stalled. */
    this.dials = 0;
    this.state = 'disconnected'; // 'disconnected' | 'connecting' | 'connected' | 'error'
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.shouldReconnect = false;
    this.lastError = null;
    // Whether this connect() has opened at least once — tells a reconnect's 403
    // (session ended while we were away) from an initial connect's (a real bug).
    this.hasConnected = false;
    // Settles the in-flight _connect() promise when disconnect() abandons it
    this._abortPendingConnect = null;
    
    // Callbacks (also emit events)
    if (options.onConnected) {
      this.on('connected', options.onConnected);
    }
    if (options.onDisconnected) {
      this.on('disconnected', options.onDisconnected);
    }
    if (options.onError) {
      this.on('error', options.onError);
    }
    if (options.onReconnecting) {
      this.on('reconnecting', options.onReconnecting);
    }
  }

  /**
   * Connect to WebSocket server
   * @param {string} token - Optional token override
   * @param {string} sessionId - Optional sessionId override
   * @returns {Promise<void>}
   */
  async connect(token = null, sessionId = null) {
    // Use provided values or fall back to constructor options
    const authToken = token || this.token;
    const authSessionId = sessionId || this.sessionId;
    
    if (!authToken) {
      throw new Error(`[WebSocketClient:${this.speaker}] Token is required for connection`);
    }
    
    if (!authSessionId) {
      throw new Error(`[WebSocketClient:${this.speaker}] Session ID is required for connection`);
    }
    
    // Update stored values
    this.token = authToken;
    this.sessionId = authSessionId;
    
    // Don't connect if already connected or connecting
    if (this.state === 'connected' || this.state === 'connecting') {
      console.log(`⚠️ [WebSocketClient:${this.speaker}] Already ${this.state}, skipping connect`);
      return;
    }
    
    // Close existing connection if any
    this._closeSocket();
    
    this.shouldReconnect = true;
    this.reconnectAttempts = 0;
    this.lastError = null;
    this.hasConnected = false;
    return this._connect();
  }

  /**
   * One connection attempt. If it hasn't opened after `secondDialAfter`, dials a
   * second socket and keeps whichever opens first: on some networks a new
   * connection stalls for many seconds while the next one opens right away
   * (SAYSO-788). The other socket is closed, so only one ever carries audio.
   * @private
   */
  _connect() {
    return new Promise((resolve, reject) => {
      this.state = 'connecting';
      this.reconnectAttempts++;
      this.dials = 0;

      // Build WebSocket URL with query params
      const baseUrl = getWebSocketUrl(this.endpoint);
      const url = new URL(baseUrl);
      url.searchParams.set('token', this.token);
      url.searchParams.set('sessionId', this.sessionId);

      let timeout = null;
      let secondDial = null;
      const stopWaiting = () => {
        clearTimeout(timeout);
        clearTimeout(secondDial);
        this._abortPendingConnect = null;
      };

      const dial = () => {
        // Numbers every socket, so the server can tell a stalled attempt that reaches it late
        // from the one that is streaming and keep the newer (SAYSO-788).
        url.searchParams.set('dial', String(++lastDial));
        const ws = new WebSocket(url.toString());
        this.dials++;
        this._dialing.add(ws);

        // Connection opened
        ws.on('open', () => {
          stopWaiting();
          this._dialing.delete(ws);
          this._closeSocket(); // the other attempt, if there is one
          this.ws = ws;
          this.state = 'connected';
          this.reconnectAttempts = 0;
          this.lastError = null;
          this.hasConnected = true;
          this.emit('connected');
          resolve();
        });

        // Message received (for future use - transcripts, etc.)
        ws.on('message', (data) => {
          // Backend might send JSON messages (transcripts, errors, etc.)
          try {
            const message = JSON.parse(data.toString());
            console.log(`🔴 [WebSocketClient:${this.speaker}] Message received:`, message);
            this.emit('message', message);
          } catch (e) {
            // Binary message or non-JSON
            this.emit('message', data);
          }
        });

        // Connection error
        ws.on('error', (error) => {
          if (this._dialing.has(ws) && this._dialing.size > 1) {
            console.warn(`⚠️ [WebSocketClient:${this.speaker}] One of two connection attempts failed:`, error.message);
            this._dialing.delete(ws);
            this._discard(ws);
            return; // the other one is still trying
          }
          stopWaiting();
          console.error(`❌ [WebSocketClient:${this.speaker}] WebSocket error:`, error.message);
          this.lastError = error;
          this.state = 'error';
          // The server answers 403 only for session_not_found / _stopped /
          // _forbidden — terminal for this sessionId, so a retry can never land.
          // Token problems are 401 and server faults 503 (SAYSO-532).
          if (streamingErrorCode(error) === 'HTTP_403') {
            this.shouldReconnect = false;
            if (this.hasConnected) {
              // The session ended while the socket was down (typically the Mac
              // slept past the Redis TTL). Expected, so not an 'error'.
              this.emit('session-gone', error);
              reject(error);
              return;
            }
          }
          this.emit('error', error);
          reject(error);
        });
        
        // Connection closed
        ws.on('close', (code, reason) => {
          stopWaiting();
          this._dialing.delete(ws);
          this._handleDisconnect(code);
        });
      };

      try {
        dial();

        // Connection timeout
        timeout = setTimeout(() => {
          if (this.state === 'connecting') {
            stopWaiting();
            console.error(`⏱️ [WebSocketClient:${this.speaker}] Connection timeout`);
            this._closeSocket();
            const timeoutError = new Error('Connection timeout');
            timeoutError.code = 'ETIMEDOUT';
            this.lastError = timeoutError;
            this._handleDisconnect();
            reject(timeoutError);
          }
        }, CONNECTION_CONFIG.timeout);

        secondDial = setTimeout(() => {
          console.warn(`⚠️ [WebSocketClient:${this.speaker}] Not connected after ${CONNECTION_CONFIG.secondDialAfter}ms, trying a second connection`);
          dial();
        }, CONNECTION_CONFIG.secondDialAfter);

        this._abortPendingConnect = (error) => {
          stopWaiting();
          reject(error);
        };

      } catch (error) {
        stopWaiting();
        console.error(`❌ [WebSocketClient:${this.speaker}] Failed to create WebSocket:`, error);
        this.lastError = error;
        this.state = 'error';
        this.emit('error', error);
        reject(error);
      }
    });
  }

  /**
   * Handle disconnection and attempt reconnection if needed
   * @private
   */
  _handleDisconnect(closeCode = 1006) {
	console.log(`[WSClient:${this.speaker}] _handleDisconnect code=${closeCode} attempts=${this.reconnectAttempts} shouldReconnect=${this.shouldReconnect}`);
    this.state = 'disconnected';
    this.ws = null;
    this.emit('disconnected');

    if (closeCode === 1000) {
      this.shouldReconnect = false;
      return;
    }

    // Attempt reconnection if enabled and within retry limit
    if (this.shouldReconnect && this.reconnectAttempts < CONNECTION_CONFIG.reconnectAttempts) {
      const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempts), 10000); // Exponential backoff, max 10s
      console.log(`🔄 [WebSocketClient:${this.speaker}] Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts}/${CONNECTION_CONFIG.reconnectAttempts})...`);
      
      this.emit('reconnecting', {
        attempt: this.reconnectAttempts,
        maxAttempts: CONNECTION_CONFIG.reconnectAttempts,
        delay
      });
      
      this.reconnectTimer = setTimeout(() => {
        this._connect().catch((error) => {
          console.error(`❌ [WebSocketClient:${this.speaker}] Reconnection failed:`, error.message);
        });
      }, delay);
    } else if (this.shouldReconnect && this.reconnectAttempts >= CONNECTION_CONFIG.reconnectAttempts) {
      console.error(`❌ [WebSocketClient:${this.speaker}] Max reconnection attempts reached`);
      this.shouldReconnect = false;
      let giveUpError = this.lastError;
      if (!giveUpError) {
        giveUpError = new Error(`[WebSocketClient:${this.speaker}] Max reconnection attempts reached`);
        giveUpError.code = 'WS_CLOSED_NO_ERROR';
      }
      this.emit('give-up', giveUpError);
    }
  }

  /**
   * Send binary audio data
   * @param {Buffer} buffer - Audio buffer to send (PCM16, 16kHz, mono)
   * @returns {boolean} - True if sent successfully, false otherwise
   */
  send(buffer) {
    if (!this.isConnected()) {
      console.warn(`⚠️ [WebSocketClient:${this.speaker}] Cannot send data - not connected (state: ${this.state})`);
      return false;
    }
    
    if (!Buffer.isBuffer(buffer)) {
      console.error(`❌ [WebSocketClient:${this.speaker}] Invalid buffer - must be a Buffer`);
      return false;
    }
    
    try {
      this.ws.send(buffer, { binary: true });
      return true;
    } catch (error) {
      console.error(`❌ [WebSocketClient:${this.speaker}] Failed to send data:`, error.message);
      this.lastError = error;
      reportStreamingError(error, {
        speaker: this.speaker,
        endpoint: this.endpoint,
        sessionId: this.sessionId,
        stage: 'send'
      });
      this.emit('error', error);
      return false;
    }
  }

  /**
   * Send a JSON control message (e.g. force_endpoint after mic route change)
   * @param {Object} payload - Serializable object
   * @returns {boolean}
   */
  sendJson(payload) {
    if (!this.isConnected()) {
      console.warn(`⚠️ [WebSocketClient:${this.speaker}] Cannot send JSON — not connected (state: ${this.state})`);
      return false;
    }
    try {
      this.ws.send(JSON.stringify(payload));
      return true;
    } catch (error) {
      console.error(`❌ [WebSocketClient:${this.speaker}] Failed to send JSON:`, error.message);
      this.lastError = error;
      reportStreamingError(error, {
        speaker: this.speaker,
        endpoint: this.endpoint,
        sessionId: this.sessionId,
        stage: 'send'
      });
      this.emit('error', error);
      return false;
    }
  }

  /**
   * Disconnect from WebSocket server
   * @param {boolean} shouldReconnect - Whether to allow reconnection after disconnect
   */
  async disconnect(shouldReconnect = false) {
    this.shouldReconnect = shouldReconnect;
    
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    
    this._closeSocket();

    // A connect() still mid-handshake just lost its listeners, so it would never
    // settle and start() would hang on it. Reject with a marked error that the
    // streamer knows not to report — nothing failed, we hung up on purpose.
    if (this._abortPendingConnect) {
      const abortError = new Error(`[WebSocketClient:${this.speaker}] Disconnected before connection was established`);
      abortError.code = 'WS_DISCONNECTED';
      const abort = this._abortPendingConnect;
      this._abortPendingConnect = null;
      abort(abortError);
    }
    
    this.state = 'disconnected';
    this.reconnectAttempts = 0;
    this.emit('disconnected');
  }

  /**
   * Detach and close the current socket and any still opening.
   * @private
   */
  _closeSocket() {
    for (const ws of this._dialing) this._discard(ws);
    this._dialing.clear();
    if (this.ws) {
      this._discard(this.ws);
      this.ws = null;
    }
  }

  /**
   * Closing a socket that is still CONNECTING makes `ws` abort the handshake and
   * emit 'error' on the next tick; with every listener removed that becomes an
   * uncaught exception (SAYSO-414), so a no-op handler has to stay attached.
   * @private
   */
  _discard(ws) {
    ws.removeAllListeners();
    ws.on('error', () => {});
    ws.close();
  }

  /**
   * Check if WebSocket is connected
   * @returns {boolean}
   */
  isConnected() {
    return this.state === 'connected' && this.ws && this.ws.readyState === WebSocket.OPEN;
  }

  /**
   * Get current connection state
   * @returns {string} - 'disconnected' | 'connecting' | 'connected' | 'error'
   */
  getState() {
    return this.state;
  }

  /**
   * Update token (useful if token expires)
   * @param {string} token - New token
   */
  updateToken(token) {
    this.token = token;
  }

  /**
   * Update session ID
   * @param {string} sessionId - New session ID
   */
  updateSessionId(sessionId) {
    this.sessionId = sessionId;
  }
}

module.exports = {
  WebSocketClient
};