import { useCallback, useEffect, useState } from 'react';

// The last list main sent this window, so a component mounted later starts with it
// instead of an empty one: main's answer can wait on the mic opening (SAYSO-962)
let lastEnabledFeatures: string[] = [];

export function useEnabledFeatures() {
    const [enabledFeatures, setEnabledFeatures] = useState<string[]>(lastEnabledFeatures);

    useEffect(() => {
        const ipcRenderer = window.electron?.ipcRenderer;
        if (!ipcRenderer) return;

        const handleFeaturesChanged = (data: unknown) => {
            lastEnabledFeatures = (data as { enabledFeatures: string[] }).enabledFeatures ?? [];
            setEnabledFeatures(lastEnabledFeatures);
        };

        const offFeaturesChanged = ipcRenderer.on('enabled-features-changed', handleFeaturesChanged);
        ipcRenderer.send('get-enabled-features');

        return () => {
            offFeaturesChanged?.();
        };
    }, []);

    const hasFeature = useCallback((key: string) => enabledFeatures.includes(key), [enabledFeatures]);

    return { enabledFeatures, hasFeature };
}
