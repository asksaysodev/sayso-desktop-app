import { FaStop } from "react-icons/fa6";
import { GrPowerReset } from "react-icons/gr";
import { LuLoader } from "react-icons/lu";
import CallTimer from "./CallTimer";
import { useCoachWindowStore } from "../../store/coachWindowStore";
import { CoachFeature } from "@/types/store/coachWindowStore";

const ICON_SIZE = 15;

interface Props {
    coachFeature: CoachFeature;
    handleCoach: () => void;
    onRequestReset?: () => void;
}

export default function CoachActiveButtons({ coachFeature, handleCoach, onRequestReset }: Props) {
    const isCoachLoading = useCoachWindowStore(state => state.isCoachLoading);
    const isResettingCueSession = useCoachWindowStore(state => state.cue.isResettingCueSession);

    const disableButtons = isCoachLoading || isResettingCueSession;

    // These take the place of the Start buttons right at the press, so the second click of a
    // double-click on Start can land here (SAYSO-788)
    const unlessDoubleClick = (action?: () => void) => (event: React.MouseEvent) => {
        if (event.detail <= 1) action?.();
    };

    return (
        <>
            {/* Reset + Stop are one group in the active toolbar's spacing (SAYSO-566) */}
            <div className="coach-session-controls">
            {coachFeature === 'cue' &&
                <button
                className={`coach-button reset ${isResettingCueSession ? 'loading' : ''}`}
                onClick={unlessDoubleClick(onRequestReset)}
                disabled={disableButtons}
                >
                    {isResettingCueSession && (
                        <LuLoader size={ICON_SIZE} className="loading-spinner" />
                    )}
                    <GrPowerReset size={ICON_SIZE} className={`${isResettingCueSession ? 'hidden' : ''}`} />
                </button>
            } 
            <button
                className={`coach-button stop ${isCoachLoading ? 'loading' : ''}`}
                onClick={unlessDoubleClick(handleCoach)}
                disabled={disableButtons}
                >
                {isCoachLoading && (
                    <LuLoader size={ICON_SIZE} className="loading-spinner" />
                )}
                <FaStop size={ICON_SIZE} className={`${isCoachLoading ? 'hidden' : ''}`} />
            </button>
            </div>

            <CallTimer shouldStopTimer={disableButtons}/>
        </>
    )
}