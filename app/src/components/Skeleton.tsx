export function SkeletonCard() {
  return (
    <div className="card skeleton" aria-hidden="true">
      <div className="sk sk-thumb" />
      <div className="card-body">
        <div className="sk sk-line sk-short" />
        <div className="sk sk-line" />
        <div className="sk sk-line" />
        <div className="sk sk-line sk-medium" />
      </div>
    </div>
  );
}

export function SkeletonList({ count = 5 }: { count?: number }) {
  return (
    <div role="status" aria-label="Carregando notícias">
      {Array.from({ length: count }, (_, i) => (
        <SkeletonCard key={i} />
      ))}
    </div>
  );
}
