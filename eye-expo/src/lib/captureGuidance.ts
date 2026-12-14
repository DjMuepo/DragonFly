export type CaptureView = 'front' | 'rear' | 'left' | 'right' | 'top';
export type GuidanceInput = { shape?: 'simple' | 'complex' | 'unknown'; captured: CaptureView[]; multiViewInference: boolean };
export type GuidanceStep = { view: CaptureView; required: false; why: string };

const COMPLEX_VIEWS: CaptureView[] = ['front', 'rear', 'left', 'right', 'top'];
const SIMPLE_VIEWS: CaptureView[] = ['front', 'top'];

export function suggestViews({ shape = 'unknown', captured }: GuidanceInput): GuidanceStep[] {
  const wanted = shape === 'simple' ? SIMPLE_VIEWS : shape === 'complex' ? COMPLEX_VIEWS : ['front', 'rear', 'top'] as CaptureView[];
  return wanted.filter((view) => !captured.includes(view)).map((view) => ({ view, required: false, why: whyView(view) }));
}

function whyView(view: CaptureView): string {
  switch (view) {
    case 'front': return 'Shows the clearest, most complete outline.';
    case 'rear': return 'Useful when the back differs from the front.';
    case 'left': return 'Helps you check the left side is not hidden.';
    case 'right': return 'Helps you check the right side is not hidden.';
    case 'top': return 'Shows lids, openings and overall footprint.';
  }
}

export function multiPhotoDisclosure(multiViewInference: boolean): string {
  return multiViewInference
    ? 'Additional photos can improve the reconstruction.'
    : 'The current reconstruction engine uses one photo. Extra angles only help you choose the clearest photo; they do not change the 3D result.';
}
