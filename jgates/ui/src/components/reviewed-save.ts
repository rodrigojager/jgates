import { useCallback, useRef, useState } from "react";

interface Reviewed<Payload, Preview> {
  payload: Payload;
  preview: Preview;
}

/** The preview and save requests share a snapshot of their JSON request body. */
export function useReviewedSave<Payload, Preview>(payload: Payload) {
  const key = JSON.stringify(payload);
  const [current, setCurrent] = useState(() => ({ key }));
  const [last, setLast] = useState<{ form: typeof current; value: Reviewed<Payload, Preview> } | null>(null);
  const request = useRef(0);

  // Invalidate during render so Save cannot use the previous diff for even
  // one frame. A new identity also expires a preview after an edit is reverted.
  if (current.key !== key) setCurrent({ key });

  const clear = useCallback(() => {
    request.current++;
    setLast(null);
  }, []);
  const review = useCallback(async (fetchPreview: (snapshot: Payload) => Promise<Preview>) => {
    clear();
    const id = request.current;
    const snapshot = JSON.parse(current.key) as Payload;
    const preview = await fetchPreview(snapshot);
    if (id === request.current) setLast({ form: current, value: { payload: snapshot, preview } });
  }, [clear, current]);

  return { reviewed: current.key === key && last?.form === current ? last.value : null, review, clear };
}
