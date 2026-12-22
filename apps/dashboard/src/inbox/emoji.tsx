import { t } from '../i18n';

/** The ones a support team uses. Any other can be typed with the computer's own picker. */
const EMOJI = [...'😊😀😄😉😍🤗🤔😅😂🙏👍👎👏🙌👋🤝💪👌❤️💙🎉🎁⭐✨🔥✅❌⚠️❓💡📦🚚📅⏰📞📧📎🔗💳🛒🧾🔒🔧🏠🌍☀️☕🍀'.matchAll(/\p{Extended_Pictographic}\uFE0F?/gu)].map(([emoji]) => emoji);

export function EmojiPicker({ onPick, onClose }: { onPick: (emoji: string) => void; onClose: () => void }) {
  return (
    <section
      className="grid grid-cols-[repeat(auto-fill,minmax(2.5rem,1fr))] gap-1 rounded-lg border border-slate-200 bg-white p-2 dark:border-slate-700 dark:bg-slate-900"
      aria-label={t('emoji')}
      onKeyDown={(event) => {
        if (event.key === 'Escape') onClose();
      }}
    >
      {EMOJI.map((emoji) => (
        <button key={emoji} type="button" className="flex h-10 cursor-pointer items-center justify-center rounded-lg text-xl hover:bg-slate-100 dark:hover:bg-slate-800" onClick={() => onPick(emoji)}>{emoji}</button>
      ))}
    </section>
  );
}
