import { ImageOff } from "lucide-react";
import { useEffect, useState } from "react";

export function ImageThumb({
	src,
	label,
	badge,
	onOpen,
	openOnError = false,
}: {
	src: string;
	label: string;
	badge?: number;
	onOpen: () => void;
	openOnError?: boolean;
}) {
	const [bad, setBad] = useState(!src);
	useEffect(() => {
		setBad(!src);
	}, [src]);
	const unavailable = bad || !src;
	const fallback = unavailable && (
		<span className="flex h-full w-full flex-col items-center justify-center gap-1 px-2 text-center text-m-xs text-m-text-2">
			<ImageOff size={16} className="shrink-0 text-m-text-3" aria-hidden />
			<span className="whitespace-nowrap">图片 {label}</span>
		</span>
	);
	const shell = "relative block h-20 w-20 shrink-0 overflow-hidden rounded-m-md border border-m-border bg-m-surface";
	if (unavailable && !openOnError) return <span className={shell}>{fallback}</span>;
	return (
		<button
			type="button"
			onClick={onOpen}
			aria-label={`预览图片 ${label}`}
			className={`${shell} active:opacity-80`}
		>
			{unavailable ? fallback : (
				<>
					<img src={src} alt={label} loading="lazy" decoding="async" onError={() => setBad(true)} className="block h-full w-full object-cover" />
					{badge !== undefined && (
						<span className="pointer-events-none absolute top-1 left-1 flex h-4 min-w-4 items-center justify-center rounded-m-sm bg-m-bg-elev/90 px-1 font-m-mono text-[10px] font-semibold leading-none text-m-text ring-1 ring-m-border">
							{badge}
						</span>
					)}
				</>
			)}
		</button>
	);
}
