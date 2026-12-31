import type { RegionOperation } from './intelligenceApi';

export type SurfacePick = { point: [number, number, number]; normal: [number, number, number] };
export function readSurfacePick(viewer: any, x: number, y: number): SurfacePick | null {
  try {
    const hit = viewer?.positionAndNormalFromPoint?.(x, y);
    const vec = (v: any): [number, number, number] => [v.x, v.y, v.z];
    if (!hit?.position || !hit?.normal) return null;
    const point = vec(hit.position), normal = vec(hit.normal);
    if (![...point, ...normal].every(Number.isFinite) || Math.hypot(...normal) < .9 || Math.hypot(...normal) > 1.1) return null;
    return { point, normal };
  } catch { return null; }
}

// Deliberately constrained: unsupported natural language never silently becomes another edit.
export function parseRegionCommand(input: string): { operation: RegionOperation; amount: number } | null {
  const cmd = input.toLowerCase().trim().replace(/[.!?]+$/, '').replace(/\s+/g, ' ');
  if (/^smooth(?: (?:this|selected|the selected) (?:area|surface|patch))?$/.test(cmd)) return { operation: 'smooth', amount: .2 };
  if (/^(?:reduce|smooth down) (?:this |the selected )?(?:bump|protrusion)$/.test(cmd)) return { operation: 'reduce_bump', amount: .2 };
  const match = /^(push out|push in|thicken)(?: (?:this|the selected) (?:area|patch|chord))? by (\d+(?:\.\d+)?|\.\d+) mm$/.exec(cmd);
  if (!match) return null;
  const amount = Number(match[2]);
  if (!Number.isFinite(amount) || amount < .05 || amount > .5) return null;
  return { operation: match[1] === 'push out' ? 'push_out' : match[1] === 'push in' ? 'push_in' : 'thicken', amount };
}
