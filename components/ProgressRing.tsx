type Props = {
  /** "fill" runs once over `durationMs`; "spin" is indeterminate. */
  variant: "fill" | "spin";
  durationMs?: number;
};

const R = 9;
const C = 2 * Math.PI * R;

export function ProgressRing({ variant, durationMs = 1500 }: Props) {
  return (
    <svg
      className={variant === "spin" ? "ring-spin" : undefined}
      width="22"
      height="22"
      viewBox="0 0 24 24"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r={R} fill="none" stroke="rgba(255,255,255,0.28)" strokeWidth="2.5" />
      <circle
        className={variant === "fill" ? "ring-fill" : undefined}
        cx="12"
        cy="12"
        r={R}
        fill="none"
        stroke="#fff"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeDasharray={C}
        strokeDashoffset={variant === "spin" ? C * 0.7 : C}
        transform="rotate(-90 12 12)"
        style={{ animationDuration: `${durationMs}ms` }}
      />
    </svg>
  );
}
