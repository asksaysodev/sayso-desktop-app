import { useCallback, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import CoachWindowMain from './components/CoachWindowMain';
import CoachPrompt from './components/CoachPrompt';
import { useCoachWindowStore } from '../store/coachWindowStore';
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

type View = 'prompt' | 'coach';

function CoachWindowApp() {
  const [view, setView] = useState<View>(startsAsPrompt ? 'prompt' : 'coach');

  const handlePromoted = useCallback(() => setView('coach'), []);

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
          {view === 'prompt'
              ? <CoachPrompt onLaunched={handleLaunched} onPromoted={handlePromoted} />
              // Coming from the prompt, the coach pill grows out of the prompt's width
              : <CoachWindowMain fromPrompt={startsAsPrompt} />}
      </QueryClientProvider>
  );
}

export default CoachWindowApp;
