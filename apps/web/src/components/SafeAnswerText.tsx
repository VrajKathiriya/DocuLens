'use client';

/**
 * Renders model output safely as plain React text nodes (no raw HTML or
 * dangerouslySetInnerHTML), preserving clean paragraph and bullet formatting.
 */
export function SafeAnswerText({ text }: { text: string }) {
  const lines = text.split('\n');

  return (
    <div className="space-y-1.5 text-sm leading-relaxed text-slate-900">
      {lines.map((line, idx) => {
        const trimmed = line.trim();
        if (!trimmed) {
          return <div key={idx} className="h-1" />;
        }
        if (/^[-*]\s+/.test(trimmed)) {
          return (
            <p key={idx} className="pl-3">
              &bull; {trimmed.replace(/^[-*]\s+/, '')}
            </p>
          );
        }
        return <p key={idx}>{trimmed}</p>;
      })}
    </div>
  );
}
