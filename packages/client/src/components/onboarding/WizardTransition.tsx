import { useEffect, useRef, useState, type ReactNode } from 'react';

interface WizardTransitionProps {
  stepKey: string;
  children: ReactNode;
}

export function WizardTransition({ stepKey, children }: WizardTransitionProps) {
  const [displayedKey, setDisplayedKey] = useState(stepKey);
  const [displayedChildren, setDisplayedChildren] = useState(children);
  const [animClass, setAnimClass] = useState('wizard-step-enter');
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (stepKey === displayedKey) {
      setDisplayedChildren(children);
      // Back on the displayed step before its exit finished (Enter then Escape within 200ms):
      // the exit animation holds its end state (opacity 0) and the cleanup cancelled the timer
      // that would have swapped it out, so the step would stay invisible. Bring it back in.
      setAnimClass('wizard-step-enter');
      return;
    }

    // Exit animation
    setAnimClass('wizard-step-exit');
    const exitTimer = setTimeout(() => {
      setDisplayedKey(stepKey);
      setDisplayedChildren(children);
      setAnimClass('wizard-step-enter');
    }, 200); // exit duration

    return () => clearTimeout(exitTimer);
  }, [stepKey, children, displayedKey]);

  return (
    <div ref={containerRef} className={`wizard-step ${animClass}`} aria-live="polite">
      {displayedChildren}
    </div>
  );
}
