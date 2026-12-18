import { ArrowDownToLine, ArrowUpToLine } from 'lucide-react';
import { InsightOrder } from '../helpers/arrangeInsights';

// Quick switch in the Insights panel for the same setting as Settings > Cue >
// Newest insight (SAYSO-812). The line on each arrow marks the end where the
// newest insight goes, so the pressed arrow shows the current order.
const OPTIONS: { value: InsightOrder; label: string; Icon: typeof ArrowUpToLine }[] = [
    { value: 'top', label: 'Newest at the top', Icon: ArrowUpToLine },
    { value: 'bottom', label: 'Newest at the bottom', Icon: ArrowDownToLine },
];

interface Props {
    value: InsightOrder;
    onChange: (value: InsightOrder) => void;
}

export default function InsightOrderSwitch({ value, onChange }: Props) {
    return (
        <div className="insight-order-switch" role="group" aria-label="Newest insight">
            <span className="insight-order-switch__label">Newest</span>
            <div className="insight-order-switch__track">
                {OPTIONS.map(({ value: option, label, Icon }) => (
                    <button
                        key={option}
                        type="button"
                        className="insight-order-switch__option"
                        aria-pressed={value === option}
                        aria-label={label}
                        title={label}
                        onClick={() => { if (value !== option) onChange(option); }}
                    >
                        <Icon size={14} />
                    </button>
                ))}
            </div>
        </div>
    );
}
