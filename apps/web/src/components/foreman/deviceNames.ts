import type { ReservationDevice } from "@t3tools/shared/reservationDevices";

export const deviceNames: Record<string, string> = {
  "4060": "4060 Ti",
  "3090": "3090 Ti",
  "3080": "3080 Ti",
  "7600": "RX 7600",
  mac: "Mac mini",
  laptop: "Laptop",
  colab: "Google Colab",
  "5060": "5060 Ti",
} satisfies Record<ReservationDevice, string>;

/** Colab reserves a notebook. Google chooses the actual GPU at connection time. */
export function gpuName(id: string): string {
  if (id === "mac") return "Apple M4";
  if (id === "laptop") return "Intel Arc 140V";
  if (id === "colab") return "Colab slot";
  return deviceNames[id] ?? id;
}
