import schoolLogo from "@/assets/school-logo.webp";
import { cn } from "@/lib/cn";

export function SchoolLogo({ className }: { className: string }) {
  return (
    <img
      src={schoolLogo}
      alt="אור מנחם"
      width={576}
      height={295}
      className={cn("h-auto max-w-full shrink-0", className)}
    />
  );
}
