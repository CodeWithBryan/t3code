import { memo, useCallback } from "react";
import { EyeIcon, EyeOffIcon } from "lucide-react";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

interface PrWatchToggleProps {
  prNumber: number | null;
  isWatching: boolean;
  onToggle: (enabled: boolean) => void;
}

export const PrWatchToggle = memo(function PrWatchToggle({
  prNumber,
  isWatching,
  onToggle,
}: PrWatchToggleProps) {
  const handleToggle = useCallback(() => {
    onToggle(!isWatching);
  }, [isWatching, onToggle]);

  if (prNumber === null) return null;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            onClick={handleToggle}
            className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs cursor-pointer outline-hidden hover:bg-accent focus-visible:ring-1 focus-visible:ring-ring ${isWatching ? "text-green-400" : "text-muted-foreground opacity-60"}`}
          >
            {isWatching ? (
              <EyeIcon className="size-3.5" />
            ) : (
              <EyeOffIcon className="size-3.5" />
            )}
            <span>PR #{prNumber}</span>
          </button>
        }
      />
      <TooltipPopup>
        {isWatching
          ? "PR comment monitoring active. Click to disable."
          : "Enable PR comment monitoring for this branch."}
      </TooltipPopup>
    </Tooltip>
  );
});
