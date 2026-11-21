/**
 * 通讯录标签 —— 好友分组（在线/离线）/ 搜索 / 添加好友 / 好友申请 / 资料页。
 * WS: friend-list / friend-pending / friend-search / friend-request / friend-accept|reject|cancel。
 */
import React, { useEffect, useMemo, useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, SectionList, FlatList, TextInput, ActivityIndicator, Alert,
} from 'react-native';
import {
  Check, ChevronRight, Inbox, Search, Undo2, UserPlus, Users, X,
} from 'lucide-react-native';
import { signaling } from '../../services/signaling';
import { useStore, PeerUser, FriendRequest } from '../../store';
import { store } from '../../store';
import { LocalUser } from '../../storage';
import { ThemeTokens, Avatar, EmptyState, PageHeader, Field, PrimaryButton, ListSkeleton } from '../../components/ui';
import { radii, spacing } from '../../theme';
import ContactProfile from './ContactProfile';

type SubView = { name: 'list' } | { name: 'add' } | { name: 'pending' } | { name: 'profile'; user: PeerUser };

export default function ContactsTab({ t, user }: { t: ThemeTokens; user: LocalUser }) {
  const friends = useStore((s) => s.friends);
  const pending = useStore((s) => s.pending);
  const connected = useStore((s) => s.connected);
  const event = useStore((s) => s.event);
  const [sub, setSub] = useState<SubView>({ name: 'list' });
  const [filter, setFilter] = useState('');
  const [searchResult, setSearchResult] = useState<PeerUser[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [requested, setRequested] = useState<number[]>([]);
  const [busyPending, setBusyPending] = useState<number[]>([]);

  useEffect(() => { store.refreshCore(); }, []);
  useEffect(() => {
    if (event?.type === 'friend-search-result') {
      setSearchResult(event.payload.users || []);
      setSearching(false);
    }
  }, [event?.nonce]);

  const isOnline = (f: PeerUser) => !!(f as any).online;
  const filtered = useMemo(() => {
    const kw = filter.trim().toLowerCase();
    const arr = kw ? friends.filter((f) => [f.name, f.phone, f.email].some((v) => (v || '').toLowerCase().includes(kw))) : friends;
    return arr;
  }, [friends, filter]);

  const sections = useMemo(() => [
    { title: `在线 · ${filtered.filter(isOnline).length}`, data: filtered.filter(isOnline) },
    { title: `离线 · ${filtered.filter((f) => !isOnline(f)).length}`, data: filtered.filter((f) => !isOnline(f)) },
  ].filter((s) => s.data.length > 0), [filtered]);

  const doSearch = () => {
    const q = filter.trim();
    if (!q) return;
    setSearching(true);
    signaling.send({ type: 'friend-search', q });
  };

  const toggleBusyPending = (id: number, on: boolean) => {
    setBusyPending((arr) => (on ? [...arr, id] : arr.filter((n) => n !== id)));
  };

  if (sub.name === 'profile') {
    return <ContactProfile t={t} user={user} peer={sub.user} onBack={() => setSub({ name: 'list' })} />;
  }

  if (sub.name === 'add') {
    return (
      <View style={[styles.root, { backgroundColor: t.bg }]}>
        <PageHeader t={t} title="添加好友" icon={UserPlus} onBack={() => setSub({ name: 'list' })} />
        <View style={styles.pad}>
          <Field value={filter} onChangeText={(v) => { setFilter(v); setSearchResult(null); }}
            placeholder="手机号 / 邮箱 / 姓名" t={t}
            right={<Search size={18} color={t.textSub} />}
            onSubmitEditing={doSearch} returnKeyType="search" />
          <PrimaryButton title="搜索用户" onPress={doSearch} loading={searching}
            disabled={!filter.trim()} t={t} icon={Search} />
          {searchResult && searchResult.length === 0 ? <EmptyState text="未找到匹配用户" t={t} icon={Search} /> : null}
          {searchResult && searchResult.length > 0 ? (
            <FlatList
              data={searchResult}
              keyExtractor={(u) => String(u.id)}
              style={{ marginTop: spacing.md }}
              renderItem={({ item }) => {
                const sent = requested.includes(item.id);
                return (
                  <View style={[styles.row, { backgroundColor: t.surface, borderColor: t.border }]}>
                    <Avatar name={item.name} uri={item.avatarUrl} t={t} />
                    <View style={{ flex: 1, marginLeft: 10 }}>
                      <Text style={{ color: t.text, fontWeight: '600' }}>{item.name}</Text>
                      <Text style={{ color: t.textSub, fontSize: 12 }}>{item.phone || item.email}</Text>
                    </View>
                    <TouchableOpacity
                      disabled={sent}
                      onPress={() => {
                        signaling.send({ type: 'friend-request', toUserId: item.id });
                        setRequested((arr) => [...arr, item.id]);
                        Alert.alert('已发送', '好友申请已发出');
                      }}
                      style={[styles.addBtn, { borderColor: sent ? t.border : t.primary, backgroundColor: sent ? t.surfaceAlt : 'transparent' }]}
                    >
                      {sent ? <Check size={16} color={t.textSub} /> : <Text style={{ color: t.primary, fontSize: 13, fontWeight: '600' }}>添加</Text>}
                    </TouchableOpacity>
                  </View>
                );
              }}
            />
          ) : null}
        </View>
      </View>
    );
  }

  if (sub.name === 'pending') {
    return (
      <View style={[styles.root, { backgroundColor: t.bg }]}>
        <PageHeader t={t} title="好友申请" icon={Inbox} onBack={() => setSub({ name: 'list' })} />
        {pending.length === 0 ? <EmptyState text="暂无好友申请" t={t} icon={Inbox} /> : (
          <FlatList
            data={pending}
            keyExtractor={(p, i) => String(p.peerId || p.requester || i)}
            renderItem={({ item }) => (
              <PendingRow t={t} item={item} busy={busyPending.includes(item.user?.id)}
                onBusy={(on) => toggleBusyPending(item.user?.id, on)} />
            )}
          />
        )}
      </View>
    );
  }

  const loading = !connected && friends.length === 0;

  return (
    <View style={[styles.root, { backgroundColor: t.bg }]}>
      <View style={[styles.header, { backgroundColor: t.surface, borderBottomColor: t.border }]}>
        <View>
          <Text style={[styles.title, { color: t.text }]}>通讯录</Text>
          <Text style={[styles.subtitle, { color: t.textSub }]}>{friends.length} 位好友</Text>
        </View>
        <TouchableOpacity style={[styles.addHeader, { backgroundColor: `${t.primary}16` }]} onPress={() => { setFilter(''); setSub({ name: 'add' }); }}>
          <UserPlus size={17} color={t.primary} />
          <Text style={{ color: t.primary, fontSize: 13, fontWeight: '600' }}>添加</Text>
        </TouchableOpacity>
      </View>
      <View style={[styles.searchWrap, { backgroundColor: t.surface }]}>
        <View style={[styles.searchBox, { backgroundColor: t.surfaceAlt, borderColor: t.border }]}>
          <Search size={17} color={t.textSub} />
          <TextInputLike value={filter} onChange={setFilter} placeholder="搜索好友" t={t} />        </View>
      </View>
      <TouchableOpacity
        style={[styles.pendingEntry, { backgroundColor: t.surface, borderBottomColor: t.border }]}
        onPress={() => setSub({ name: 'pending' })}
      >
        <View style={[styles.pendingIcon, { backgroundColor: `${t.accent}22` }]}><Inbox size={19} color={t.primary} /></View>
        <Text style={[styles.pendingText, { color: t.text }]}>好友申请</Text>
        {pending.length > 0 ? <View style={[styles.pendingBadge, { backgroundColor: t.danger }]}><Text style={styles.pendingBadgeText}>{pending.length}</Text></View> : null}
        <ChevronRight size={17} color={t.textSub} />
      </TouchableOpacity>

      {loading ? <ListSkeleton rows={6} t={t} /> : sections.length === 0 ? (
        <EmptyState text={filter ? '没有匹配的好友' : '暂无好友，点右上角添加'} t={t} icon={Users} />
      ) : (
        <SectionList
          sections={sections}
          keyExtractor={(u) => String(u.id)}
          renderSectionHeader={({ section }) => (
            <View style={[styles.sectionHeader, { backgroundColor: t.bg }]}>
              <Text style={{ color: t.textSub, fontSize: 12, fontWeight: '700' }}>{section.title}</Text>
            </View>
          )}
          renderItem={({ item }) => (
            <TouchableOpacity
              activeOpacity={0.75}
              style={[styles.row, { backgroundColor: t.surface, borderBottomColor: t.border }]}
              onPress={() => setSub({ name: 'profile', user: item })}
            >
              <Avatar name={item.name} uri={item.avatarUrl} online={isOnline(item)} t={t} />
              <View style={{ flex: 1, marginLeft: 12 }}>
                <Text style={[styles.name, { color: t.text }]}>{item.name}</Text>
                <Text style={[styles.sub, { color: t.textSub }]}>{[item.phone, item.email].filter(Boolean).join(' · ') || '暂无联系方式'}</Text>
              </View>
              <ChevronRight size={17} color={t.textSub} />
            </TouchableOpacity>
          )}
          contentContainerStyle={{ paddingBottom: 16 }}
        />
      )}
    </View>
  );
}

/** 轻量搜索输入（与列表搜索框样式一致） */
function TextInputLike({ value, onChange, placeholder, t }: {
  value: string; onChange: (v: string) => void; placeholder: string; t: ThemeTokens;
}) {
  return (
    <TextInput
      style={[styles.inlineInput, { color: t.text }]}
      value={value}
      onChangeText={onChange}
      placeholder={placeholder}
      placeholderTextColor={t.textSub}
      autoCorrect={false}
    />
  );
}

function PendingRow({ t, item, busy, onBusy }: {
  t: ThemeTokens; item: FriendRequest; busy: boolean; onBusy: (on: boolean) => void;
}) {
  const u = item.user || ({} as PeerUser);
  const act = (type: string) => {
    onBusy(true);
    signaling.send({ type, [item.incoming ? 'fromUserId' : 'toUserId']: u.id });
    setTimeout(() => onBusy(false), 1200);
  };
  return (
    <View style={[styles.row, { backgroundColor: t.surface, borderBottomColor: t.border }]}>
      <Avatar name={u.name} uri={u.avatarUrl} t={t} />
      <View style={{ flex: 1, marginLeft: 10 }}>
        <Text style={{ color: t.text, fontWeight: '600' }}>{u.name}</Text>
        <Text style={{ color: t.textSub, fontSize: 12 }}>{item.incoming ? '请求添加你为好友' : '等待对方通过'}</Text>
      </View>
      {busy ? <ActivityIndicator size="small" color={t.primary} /> : item.incoming ? (
        <View style={{ flexDirection: 'row', gap: 6 }}>
          <TouchableOpacity style={[styles.smallBtn, { borderColor: t.border }]} onPress={() => act('friend-reject')}>
            <X size={15} color={t.textSub} />
          </TouchableOpacity>
          <TouchableOpacity style={[styles.smallBtn, { borderColor: t.primary, backgroundColor: `${t.primary}16` }]} onPress={() => act('friend-accept')}>
            <Check size={15} color={t.primary} />
          </TouchableOpacity>
        </View>
      ) : (
        <TouchableOpacity style={[styles.smallBtn, { borderColor: t.border }]} onPress={() => act('friend-cancel')}>
          <Undo2 size={15} color={t.textSub} />
        </TouchableOpacity>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: { minHeight: 62, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 18, paddingTop: 6, borderBottomWidth: StyleSheet.hairlineWidth },
  title: { fontSize: 20, fontWeight: '700' },
  subtitle: { fontSize: 11, marginTop: 2 },
  addHeader: { flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 12, paddingVertical: 8, borderRadius: radii.pill },
  searchWrap: { paddingHorizontal: spacing.md, paddingVertical: 10 },
  searchBox: { flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1, borderRadius: radii.pill, paddingHorizontal: 12, height: 42 },
  inlineInput: { flex: 1, fontSize: 14, paddingVertical: 0 },
  pendingEntry: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: spacing.md, paddingVertical: 11, borderBottomWidth: StyleSheet.hairlineWidth },
  pendingIcon: { width: 36, height: 36, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  pendingText: { flex: 1, marginLeft: 10, fontSize: 15, fontWeight: '600' },
  pendingBadge: { borderRadius: 9, minWidth: 18, height: 18, alignItems: 'center', justifyContent: 'center', marginRight: 8, paddingHorizontal: 4 },
  pendingBadgeText: { color: '#fff', fontSize: 11, fontWeight: '700' },
  sectionHeader: { paddingHorizontal: spacing.md, paddingVertical: 7 },
  row: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: spacing.md, paddingVertical: 11, borderBottomWidth: StyleSheet.hairlineWidth },
  name: { fontSize: 15, fontWeight: '600' },
  sub: { fontSize: 12, marginTop: 3 },
  pad: { padding: spacing.md },
  addBtn: { minWidth: 66, height: 34, borderRadius: radii.sm, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  smallBtn: { width: 36, height: 34, borderRadius: radii.sm, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
});
