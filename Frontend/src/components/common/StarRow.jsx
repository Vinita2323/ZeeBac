/** Read-only row of five stars. */
export default function StarRow({ value = 0, size = 14 }) {
  return (
    <span className="inline-flex items-center text-amber-400" role="img" aria-label={`${value} out of 5 stars`}>
      {[1, 2, 3, 4, 5].map((i) => {
        const filled = i <= Math.round(value);
        return (
          <span
            key={i}
            aria-hidden="true"
            className={`material-symbols-outlined ${filled ? '' : 'text-slate-300'}`}
            style={{ fontSize: size, fontVariationSettings: filled ? "'FILL' 1" : "'FILL' 0" }}
          >
            star
          </span>
        );
      })}
    </span>
  );
}
