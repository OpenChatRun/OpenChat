/** Improve with AI (ADR-0043): other words for the member's own draft. It suggests, and the member decides. */
import type { RewriteStyle } from '@openchat/api-client';
import { useMutation } from '@tanstack/react-query';
import { api, errorMessage } from '../app-context';
import { t, type MessageKey } from '../i18n';

const STYLES: [RewriteStyle, MessageKey][] = [
  ['correct', 'improveCorrect'],
  ['shorter', 'improveShorter'],
  ['friendlier', 'improveFriendlier'],
  ['formal', 'improveFormal'],
];

export function ImproveReply({ workspaceId, draft, onUse, onClose }: { workspaceId: string; draft: string; onUse: (content: string) => void; onClose: () => void }) {
  const improve = useMutation({ mutationFn: (style: RewriteStyle) => api.rewriteReply(workspaceId, draft.trim(), style) });
  return (
    <section
      className="space-y-2 rounded-lg border border-slate-200 bg-white p-3 text-sm dark:border-slate-700 dark:bg-slate-900"
      aria-label={t('improve')}
      onKeyDown={(event) => {
        if (event.key === 'Escape') onClose();
      }}
    >
      <div className="flex flex-wrap gap-2">
        {STYLES.map(([style, name], index) => (
          <button key={style} type="button" className="button-quiet" autoFocus={index === 0} aria-pressed={improve.variables === style} disabled={improve.isPending || !draft.trim()} onClick={() => improve.mutate(style)}>{t(name)}</button>
        ))}
      </div>
      <div aria-live="polite" className="space-y-2">
        {improve.isPending && <p className="text-slate-600 dark:text-slate-400">{t('improveWorking')}</p>}
        {improve.data && (
          <>
            <p className="max-h-48 overflow-y-auto rounded-lg bg-slate-100 p-3 break-words whitespace-pre-wrap dark:bg-slate-800" dir="auto">{improve.data.content}</p>
            <p className="text-xs text-slate-600 dark:text-slate-400">{t('improveCheck')}</p>
          </>
        )}
        {improve.error ? <p className="error" role="alert">{errorMessage(improve.error)}</p> : null}
      </div>
      <div className="flex gap-2">
        {improve.data && <button type="button" className="button" onClick={() => onUse(improve.data.content)}>{t('improveUse')}</button>}
        <button type="button" className="button-quiet" onClick={onClose}>{t(improve.data ? 'improveKeep' : 'close')}</button>
      </div>
    </section>
  );
}
