import EmojiPicker, { EmojiStyle, Theme } from "emoji-picker-react";

// Keep emoji-picker-react behind a local module so esbuild emits a dot-free chunk filename.
export default function ProjectEmojiPicker({
  onSelect,
}: {
  onSelect(emoji: string): void;
}) {
  return (
    <EmojiPicker
      width="100%"
      height={360}
      emojiStyle={EmojiStyle.NATIVE}
      theme={Theme.AUTO}
      previewConfig={{ showPreview: false }}
      lazyLoadEmojis
      onEmojiClick={(data) => onSelect(data.emoji)}
    />
  );
}
