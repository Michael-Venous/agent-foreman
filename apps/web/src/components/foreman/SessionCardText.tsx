import { cn } from "~/lib/utils";

/** A session's name on its map card. Longer names get smaller type, so they still show in full. */
export function SessionCardText({
  title,
  detail,
  className,
}: {
  title: string;
  /** A line below the name, such as its goal. */
  detail?: string | undefined;
  className?: string;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col justify-center">
      <span
        data-session-name
        className={cn(
          detail ? "line-clamp-2" : "line-clamp-3",
          "w-full font-semibold tracking-[-0.01em] [overflow-wrap:anywhere]",
          title.length <= 34
            ? "text-[15px] leading-[1.2]"
            : title.length <= 44
              ? "text-[13px] leading-[1.2]"
              : "text-[11px] leading-[1.08]",
          className,
        )}
        title={title}
      >
        {title}
      </span>
      {detail ? (
        <span className="truncate text-[10.5px] leading-[1.3] text-slate-400" title={detail}>
          {detail}
        </span>
      ) : null}
    </div>
  );
}
