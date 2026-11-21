/**
 * 表情面板 —— 8 类分组（对齐 Web public/chat.js 的 EMOJI_GROUPS）。
 * 表情作为可选择的内容展示，分类图标使用 lucide SVG。
 */
import React, { useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, ScrollView } from 'react-native';
import {
  Apple, BriefcaseBusiness, Hand, Heart, PawPrint, PartyPopper, Smile, Sparkles, X,
} from 'lucide-react-native';
import type { LucideIcon } from 'lucide-react-native';
import { ThemeTokens, radii } from '../../theme';
import { IconButton } from '../ui';

interface EmojiGroup { name: string; icon: LucideIcon; list: string[] }

export const EMOJI_GROUPS: EmojiGroup[] = [
  { name: '笑脸', icon: Smile, list: ['😀','😃','😄','😁','😆','😅','😂','🤣','😊','😇','🙂','🙃','😉','😍','🥰','😘','🤗','🤔','😐','😴','😭','😡','🥺','😳'] },
  { name: '手势', icon: Hand, list: ['👍','👎','👌','✌️','🤞','🤟','🤘','👏','🙌','🤝','🙏','💪','👊','✊','🫶','👋','🤙','🖐️','☝️'] },
  { name: '心意', icon: Heart, list: ['❤️','🧡','💛','💚','💙','💜','🖤','🤍','💕','💞','💓','💗','💖','💘','💝','💔','💯','💢'] },
  { name: '动物', icon: PawPrint, list: ['🐶','🐱','🐭','🐹','🐰','🦊','🐻','🐼','🐨','🐯','🦁','🐮','🐷','🐸','🐵','🦄','🐝','🦋'] },
  { name: '食物', icon: Apple, list: ['🍎','🍊','🍋','🍉','🍇','🍓','🍑','🍍','🥑','🥝','🍅','🌽','🍕','🍔','🍟','🍣','🍜','🍰','☕','🧋'] },
  { name: '庆祝', icon: PartyPopper, list: ['🎉','🎊','🎈','🎁','🥳','🎂','🍾','🏆','⭐','🌟','✨','🔥','💐','🌹','🌸','🌈','☀️','🌙'] },
  { name: '办公', icon: BriefcaseBusiness, list: ['✅','❌','⭕','❗','❓','💡','📌','📎','📝','📅','📊','📈','💰','🔔','⏰','🔒','🔑','💻','📱'] },
  { name: '更多', icon: Sparkles, list: ['👀','🤌','🧠','🫡','🤖','👻','🎯','🚀','✈️','🚗','🏠','🌍','♻️','🎵','☕','🌊','⚡','💤'] },
];

export default function EmojiPicker({ t, onPick, onClose }: {
  t: ThemeTokens; onPick: (emoji: string) => void; onClose: () => void;
}) {
  const [group, setGroup] = useState(0);
  const current = EMOJI_GROUPS[group];
  return (
    <View style={[styles.root, { backgroundColor: t.surface, borderTopColor: t.border }]}>
      <View style={[styles.tabs, { borderBottomColor: t.border }]}>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.tabsContent}>
          {EMOJI_GROUPS.map((g, i) => {
            const GroupIcon = g.icon;
            const active = group === i;
            return (
              <TouchableOpacity
                key={g.name}
                onPress={() => setGroup(i)}
                style={[styles.tab, active && { backgroundColor: `${t.primary}18` }]}
              >
                <GroupIcon size={17} color={active ? t.primary : t.textSub} />
                <Text style={[styles.tabText, { color: active ? t.primary : t.textSub }]}>{g.name}</Text>
              </TouchableOpacity>
            );
          })}
        </ScrollView>
        <IconButton icon={X} onPress={onClose} t={t} size={18} label="收起表情" />
      </View>
      <ScrollView style={styles.grid} contentContainerStyle={styles.gridContent}>
        <View style={styles.emojiWrap}>
          {current.list.map((emoji, i) => (
            <TouchableOpacity key={`${emoji}-${i}`} style={styles.emojiItem} onPress={() => onPick(emoji)} activeOpacity={0.6}>
              <Text style={styles.emoji}>{emoji}</Text>
            </TouchableOpacity>
          ))}
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { borderTopWidth: StyleSheet.hairlineWidth, maxHeight: 250 },
  tabs: { flexDirection: 'row', alignItems: 'center', borderBottomWidth: StyleSheet.hairlineWidth, paddingRight: 4 },
  tabsContent: { flexDirection: 'row', alignItems: 'center', gap: 2, paddingHorizontal: 6 },
  tab: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 10, paddingVertical: 10, borderRadius: radii.sm },
  tabText: { fontSize: 12, fontWeight: '600' },
  grid: { maxHeight: 190 },
  gridContent: { paddingVertical: 6 },
  emojiWrap: { flexDirection: 'row', flexWrap: 'wrap', paddingHorizontal: 6 },
  emojiItem: { width: '12.5%', height: 44, alignItems: 'center', justifyContent: 'center' },
  emoji: { fontSize: 25, lineHeight: 30 },
});
