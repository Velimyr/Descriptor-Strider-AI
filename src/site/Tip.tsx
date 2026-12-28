// Підказка «?» біля цифри чи назви: на комп'ютері — за наведенням, на телефоні — за дотиком.
import React, { useEffect, useId, useRef, useState } from 'react';

export const Tip: React.FC<{ about: string; children: React.ReactNode }> = ({ about, children }) => {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('pointerdown', away);
      document.removeEventListener('keydown', key);
    };
  }, [open]);
  return (
    <span className={`tip${open ? ' open' : ''}`} ref={box}>
      <button type="button" aria-label={`Пояснення: ${about}`} aria-expanded={open} aria-describedby={id} onClick={() => setOpen(!open)}>?</button>
      <span role="tooltip" id={id}>{children}</span>
    </span>
  );
};
