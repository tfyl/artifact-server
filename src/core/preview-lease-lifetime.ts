import {Schema} from "effect";

/** Preview lease lifetime when a request does not ask for one. */
export const defaultPreviewLeaseSeconds = 15 * 60;

/** Shortest preview lease lifetime a request may ask for. */
export const minimumPreviewLeaseSeconds = 60;

/** Longest preview lease lifetime when an operator does not configure one. */
export const defaultPreviewLeaseMaximumSeconds = defaultPreviewLeaseSeconds;

/** Largest preview lease maximum an operator may configure: one year. */
export const maximumConfigurablePreviewLeaseSeconds = 365 * 24 * 60 * 60;

/** Preview lease maximum read from configuration text such as an environment variable. */
export const PreviewLeaseMaximumSecondsFromString = Schema.NumberFromString.check(
  Schema.isInt(),
  Schema.isBetween({
    minimum: defaultPreviewLeaseSeconds,
    maximum: maximumConfigurablePreviewLeaseSeconds,
  }),
);
