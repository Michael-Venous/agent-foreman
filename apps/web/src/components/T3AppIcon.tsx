export function T3AppIcon(props: { readonly className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      className={props.className}
    >
      <rect width="24" height="24" rx="5.5" fill="currentColor" fillOpacity="0.12" />
      <path
        d="M12 7.5V11.2M12 11.2L7.7 15.8M12 11.2L16.3 15.8"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="12" cy="6.4" r="2.3" fill="currentColor" />
      <circle cx="7.2" cy="16.5" r="2" fill="currentColor" />
      <circle cx="16.8" cy="16.5" r="2" fill="currentColor" />
    </svg>
  );
}
