export function splitGraphemes(text: string): string[] {
  const Segmenter = globalThis.Intl?.Segmenter;
  if (!Segmenter) {
    return Array.from(text);
  }

  return Array.from(new Segmenter().segment(text), (part) => part.segment);
}
