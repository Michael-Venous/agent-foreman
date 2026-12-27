/** Scheduler targets, in display order. Only explicitly requested targets can be assigned. */
export const reservationDevices = [
  "4060",
  "3090",
  "3080",
  "7600",
  "mac",
  "laptop",
  "colab",
] as const;
export type ReservationDevice = (typeof reservationDevices)[number];
