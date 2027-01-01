/**
 * Scheduler targets, in display order. Only explicitly requested targets can be assigned.
 * Board receipts store them by position, so add new ones at the end.
 */
export const reservationDevices = [
  "4060",
  "3090",
  "3080",
  "7600",
  "mac",
  "laptop",
  "colab",
  "5060",
] as const;
export type ReservationDevice = (typeof reservationDevices)[number];
