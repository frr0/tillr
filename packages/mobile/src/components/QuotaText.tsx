import { Fragment } from 'react';
import { quotaTextColor } from '../quota';

/** A percentage following "5h"/"week", or preceding "5h" when it is not a floor setting. */
const PERCENT = /((?<=\b(?:5h|week) )\d+%|(?<![\d.])\d+%(?= 5h\b(?! floor)))/;

/** Dim text whose quota percentages take their status colour. */
export function QuotaText({ text }: { text: string }) {
  return (
    <>
      {text.split(PERCENT).map((part, i) =>
        i % 2 ? (
          <span key={i} className={quotaTextColor(parseInt(part, 10))}>
            {part}
          </span>
        ) : (
          <Fragment key={i}>{part}</Fragment>
        ),
      )}
    </>
  );
}
