export function describeIntelligenceError(status: number, body: any): string {
  const detail = body?.detail;
  const code = typeof detail === 'object' ? detail?.code : undefined;
  const message = typeof detail === 'object' ? detail?.message : typeof detail === 'string' ? detail : undefined;
  if (status === 401) return 'Sign in again to continue.';
  if (status === 429 || code === 'busy') return 'The server is busy with another geometry task. Try again in a moment.';
  if (code === 'components_stale') return 'The model changed since you selected parts. Reload the analysis and select again.';
  if (code === 'would_empty_model') return 'That would remove the whole model. Keep at least one part.';
  if (code === 'large_removal_requires_confirmation') return 'That removes most of the model. Review the selection and confirm explicitly.';
  if (code === 'legacy_axes_require_standardization') return 'This model uses the legacy Z-up axes. Standardize its axes first, then centre or ground it.';
  if (code === 'nothing_to_remove') return 'Nothing would be removed by this selection.';
  if (code === 'revision_stale') return 'This model changed since you loaded it. Reload the project and try again.';
  return message || `Request failed (${status}).`;
}

export function modelPath(modelUrl: string): string {
  return modelUrl.split('?')[0].replace(/\/$/, '');
}

