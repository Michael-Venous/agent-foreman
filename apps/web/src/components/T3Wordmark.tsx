import type { SVGProps } from "react";

export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path
        d="M12 7.5V11.2M12 11.2L7.7 15.8M12 11.2L16.3 15.8"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="12" cy="6.2" r="2.6" fill="currentColor" />
      <circle cx="7.1" cy="16.8" r="2.3" fill="currentColor" />
      <circle cx="16.9" cy="16.8" r="2.3" fill="currentColor" />
    </svg>
  );
}
