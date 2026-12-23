import { useCallback, useEffect, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import CoachWindowMain from './components/CoachWindowMain';
import CoachPrompt from './components/CoachPrompt';
import { useCoachWindowStore } from '../store/coachWindowStore';
import { useEnabledFeatures } from '@/hooks/useEnabledFeatures';
import { reportCoachError } from '@/utils/errorReporting';
import type { LeadTypeEnum } from '@/types/coach';

const queryClient = new QueryClient({
    defaultOptions: {
        queries: {
            staleTime: 1000 * 60 * 2,
            gcTime: 1000 * 60 * 5
        }
    }
});

// SAYSO-566: main opens this window with ?mode=prompt when call detection spots
// a call. It turns into the coach when a lead is picked, or when the coach is
// opened from elsewhere (call-prompt:promoted). A picked session shows as
// started right away (SAYSO-788), so the coach view takes over at once and
// grows from the prompt's width straight to active.
const startsAsPrompt = new URLSearchParams(window.location.search).get('mode') === 'prompt';

// The prompt's contents fade out over the coach's bar this long
// (CoachPrompt.css .coach-prompt--leaving, 120ms, plus a little slack).
const PROMPT_LEAVE_MS = 160;

type View = 'prompt' | 'leaving' | 'coach';

function CoachWindowApp() {
  const [view, setView] = useState<View>(startsAsPrompt ? 'prompt' : 'coach');
  // Asked for while the prompt is up, so the coach view mounts knowing whether
  // it has Maps and Playbooks (SAYSO-962)
  useEnabledFeatures();

  const handlePromoted = useCallback(() => setView(v => (v === 'prompt' ? 'leaving' : v)), []);

  useEffect(() => {
    if (view !== 'leaving') return;
    const timer = setTimeout(() => setView('coach'), PROMPT_LEAVE_MS);
    return () => clearTimeout(timer);
  }, [view]);

  const handleLaunched = (leadType: LeadTypeEnum) => {
    const { setLeadType, cue_handleStartCue, isCoachLoading, isCoachActive } = useCoachWindowStore.getState();
    handlePromoted();
    // Same double-start backstop as the coach's own Start buttons (SAYSO-355)
    if (isCoachLoading || isCoachActive) return;
    setLeadType(leadType);
    cue_handleStartCue().catch(reportCoachError);
  };

  return (
      <QueryClientProvider client={queryClient}>
          {/* Coming from the prompt, the coach pill grows out of the prompt's width */}
          {view !== 'prompt' && <CoachWindowMain fromPrompt={startsAsPrompt} />}
          {view !== 'coach' && (
              <CoachPrompt leaving={view === 'leaving'} onLaunched={handleLaunched} onPromoted={handlePromoted} />
          )}
      </QueryClientProvider>
  );
}

export default CoachWindowApp;
