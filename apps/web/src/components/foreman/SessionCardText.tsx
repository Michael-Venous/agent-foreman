import { cn } from "~/lib/utils";

/** A session's name on its map card. Longer names get smaller type, so they still show in full. */
export function SessionCardText({
  title,
  detail,
  compact,
  className,
}: {
  title: string;
  /** A line below the name, such as its goal. */
  detail?: string | undefined;
  compact?: boolean;
  className?: string;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col justify-center">
      <span
        data-session-name
        className={cn(
          compact
            ? title.length <= 20
              ? "line-clamp-1 text-[14px] leading-[18px]"
              : title.length <= 44
                ? "line-clamp-2 text-[12px] leading-[12px]"
                : "line-clamp-2 text-[11px] leading-[12px]"
            : detail
              ? "line-clamp-2 text-[12px] leading-[13px]"
              : title.length <= 34
                ? "line-clamp-2 text-[15px] leading-[17px]"
                : title.length <= 44
                  ? "line-clamp-2 text-[13px] leading-[16px]"
                  : "line-clamp-3 text-[11px] leading-[12px]",
          "w-full font-semibold tracking-[-0.01em] [overflow-wrap:anywhere]",
          className,
        )}
        title={title}
      >
        {title}
      </span>
      {detail ? (
        <span
          className="truncate shrink-0 text-[10.5px] leading-[12px] text-slate-400"
          title={detail}
        >
          {detail}
        </span>
      ) : null}
    </div>
  );
}
