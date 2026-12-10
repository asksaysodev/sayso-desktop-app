import SettingsContentLayout from "./SettingsContentLayout";
import SettingsToggle from "./SettingsToggle";
import useCoachSettingsContext from "../context/CoachSettingsContext";
import { ECHO_CANCELLATION_DESCRIPTION } from "../settingsRegistry";

export default function AudioSettings() {
    const { coachSettings, mutateEchoCancellationEnabled } = useCoachSettingsContext();

    // Absent from a server before SAYSO-738: the column's default, on.
    const echoCancellationEnabled = coachSettings?.echo_cancellation_enabled ?? true;

    return (
        <SettingsContentLayout title="Audio">
            <div id="echo-cancellation" className="cue-setting-item">
                <div className="cue-setting-left">
                    <span className="cue-setting-label">Echo cancellation</span>
                    <p className="cue-setting-description">{ECHO_CANCELLATION_DESCRIPTION}</p>
                </div>
                <div className="cue-setting-right">
                    <SettingsToggle
                        options={[
                            { value: 'disabled', label: 'Disabled' },
                            { value: 'enabled', label: 'Enabled' },
                        ]}
                        value={echoCancellationEnabled ? 'enabled' : 'disabled'}
                        onChange={(value) => mutateEchoCancellationEnabled(value === 'enabled')}
                    />
                </div>
            </div>
        </SettingsContentLayout>
    );
}
