/**
 * 通讯录标签 —— 好友列表（在线/离线分组）+ 好友申请 + 添加好友搜索 + 联系人资料页。
 * WS: friend-list / friend-pending / friend-search / friend-request / friend-accept|reject|cancel / friend-profile / friend-remark
 */
import React, { useEffect, useMemo, useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, FlatList, TextInput, ActivityIndicator, Alert,
} from 'react-native';
import { signaling } from '../../services/signaling';
import { useStore, PeerUser, FriendRequest } from '../../store';
import { store } from '../../store';
import { LocalUser } from '../../storage';
import { ThemeTokens, Avatar, EmptyState, PageHeader, ConfirmDialog, Field } from '../../components/ui';
import ContactProfile from './ContactProfile';

type SubView = { name: 'list' } | { name: 'add' } | { name: 'pending' } | { name: 'profile'; user: PeerUser };

export default function ContactsTab({ t, user }: { t: ThemeTokens; user: LocalUser }) {
  const friends = useStore((s) => s.friends);
  const pending = useStore((s) => s.pending);
  const event = useStore((s) => s.event);
  const [sub, setSub] = useState<SubView>({ name: 'list' });
  const [filter, setFilter] = useState('');
  const [searchResult, setSearchResult] = useState<PeerUser[] | null>(null);

  useEffect(() => { store.refreshCore(); }, []);

  // 好友搜索结果事件
  useEffect(() => {
    if (event?.type === 'friend-search-result') setSearchResult(event.payload.users || []);
  }, [event?.nonce]);

  // 在线状态来自 friend-list-result 的 online 字段（WS 终端 id 不是 userId，不能用 peers 判断）
  const isOnline = (f: PeerUser) => !!(f as any).online;
  const filtered = useMemo(() => {
    const kw = filter.trim().toLowerCase();
    const arr = kw ? friends.filter((f) => [f.name, f.phone, f.email].some((v) => (v || '').toLowerCase().includes(kw))) : friends;
    return [...arr].sort((a, b) => Number(isOnline(b)) - Number(isOnline(a)));
  }, [friends, filter]);

  const doSearch = (q: string) => {
    if (!q.trim()) return;
    signaling.send({ type: 'friend-search', q: q.trim() });
  };

  if (sub.name === 'profile') {
    return <ContactProfile t={t} user={user} peer={sub.user} onBack={() => setSub({ name: 'list' })} />;
  }

  if (sub.name === 'add') {
    return (
      <View style={[styles.root, { backgroundColor: t.bg }]}>
        <PageHeader t={t} title="添加好友" onBack={() => setSub({ name: 'list' })} />
        <View style={{ padding: 12 }}>
          <Field value={filter} onChangeText={(v) => { setFilter(v); setSearchResult(null); }} placeholder="手机号 / 邮箱 / 姓名" t={t} />
          <TouchableOpacity style={[styles.searchBtn, { backgroundColor: t.primary }]} onPress={() => doSearch(filter)}>
            <Text style={styles.searchBtnText}>搜索</Text>
          </TouchableOpacity>
          {searchResult && searchResult.length === 0 && <EmptyState text="未找到匹配用户" t={t} />}
          {searchResult && searchResult.length > 0 && (
            <FlatList
              data={searchResult}
              keyExtractor={(u) => String(u.id)}
              renderItem={({ item }) => (
                <View style={[styles.row, { backgroundColor: t.surface, borderColor: t.border }]}>
                  <Avatar name={item.name} uri={item.avatarUrl} t={t} />
                  <View style={{ flex: 1, marginLeft: 10 }}>
                    <Text style={{ color: t.text, fontWeight: '600' }}>{item.name}</Text>
                    <Text style={{ color: t.textSub, fontSize: 12 }}>{item.phone || item.email}</Text>
                  </View>
                  <TouchableOpacity
                    style={[styles.addBtn, { borderColor: t.primary }]}
                    onPress={() => {
                      signaling.send({ type: 'friend-request', toUserId: item.id });
                      Alert.alert('已发送', '好友申请已发出');
                    }}
                  >
                    <Text style={{ color: t.primary, fontSize: 13 }}>添加</Text>
                  </TouchableOpacity>
                </View>
              )}
            />
          )}
        </View>
      </View>
    );
  }

  if (sub.name === 'pending') {
    return (
      <View style={[styles.root, { backgroundColor: t.bg }]}>
        <PageHeader t={t} title="好友申请" onBack={() => setSub({ name: 'list' })} />
        {pending.length === 0 ? <EmptyState text="暂无好友申请" t={t} /> : (
          <FlatList
            data={pending}
            keyExtractor={(p, i) => String(p.peerId || p.requester || i)}
            renderItem={({ item }) => <PendingRow t={t} item={item} />}
          />
        )}
      </View>
    );
  }

  return (
    <View style={[styles.root, { backgroundColor: t.bg }]}>
      <View style={[styles.header, { backgroundColor: t.surface, borderBottomColor: t.border }]}>
        <Text style={[styles.title, { color: t.text }]}>通讯录</Text>
        <TouchableOpacity onPress={() => setSub({ name: 'add' })}><Text style={[styles.headerBtn, { color: t.primary }]}>＋ 添加</Text></TouchableOpacity>
      </View>
      <View style={[styles.searchWrap, { backgroundColor: t.surface }]}>
        <TextInput style={[styles.search, { backgroundColor: t.surfaceAlt, color: t.text, borderColor: t.border }]} placeholder="搜索好友" placeholderTextColor={t.textSub} value={filter} onChangeText={setFilter} />
      </View>
      <TouchableOpacity style={[styles.pendingEntry, { backgroundColor: t.surface, borderBottomColor: t.border }]} onPress={() => setSub({ name: 'pending' })}>
        <Text style={{ fontSize: 18 }}>📩</Text>
        <Text style={[styles.pendingText, { color: t.text }]}>好友申请</Text>
        {pending.length > 0 && <View style={styles.pendingBadge}><Text style={styles.pendingBadgeText}>{pending.length}</Text></View>}
        <Text style={{ color: t.textSub }}>›</Text>
      </TouchableOpacity>
      <FlatList
        data={filtered}
        keyExtractor={(u) => String(u.id)}
        renderItem={({ item }) => (
          <TouchableOpacity style={[styles.row, { backgroundColor: t.surface, borderBottomColor: t.border }]} onPress={() => setSub({ name: 'profile', user: item })}>
            <View style={{ position: 'relative' }}>
              <Avatar name={item.name} uri={item.avatarUrl} t={t} />
              {isOnline(item) && <View style={styles.onlineDot} />}
            </View>
            <View style={{ flex: 1, marginLeft: 12 }}>
              <Text style={[styles.name, { color: t.text }]}>{item.name}</Text>
              <Text style={[styles.sub, { color: t.textSub }]}>{item.phone || item.email || ''}</Text>
            </View>
            <Text style={{ color: t.textSub }}>›</Text>
          </TouchableOpacity>
        )}
        ListEmptyComponent={<EmptyState text="暂无好友，点右上角添加" t={t} />}
      />
    </View>
  );
}

function PendingRow({ t, item }: { t: ThemeTokens; item: FriendRequest }) {
  const u = item.user || ({} as PeerUser);
  return (
    <View style={[styles.row, { backgroundColor: t.surface, borderBottomColor: t.border }]}>
      <Avatar name={u.name} uri={u.avatarUrl} t={t} />
      <View style={{ flex: 1, marginLeft: 10 }}>
        <Text style={{ color: t.text, fontWeight: '600' }}>{u.name}</Text>
        <Text style={{ color: t.textSub, fontSize: 12 }}>{item.incoming ? '请求添加你为好友' : '等待对方通过'}</Text>
      </View>
      {item.incoming ? (
        <View style={{ flexDirection: 'row', gap: 6 }}>
          <TouchableOpacity style={[styles.smallBtn, { borderColor: t.border }]} onPress={() => signaling.send({ type: 'friend-reject', fromUserId: u.id })}>
            <Text style={{ color: t.textSub, fontSize: 12 }}>拒绝</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[styles.smallBtn, { borderColor: t.primary }]} onPress={() => signaling.send({ type: 'friend-accept', fromUserId: u.id })}>
            <Text style={{ color: t.primary, fontSize: 12 }}>同意</Text>
          </TouchableOpacity>
        </View>
      ) : (
        <TouchableOpacity style={[styles.smallBtn, { borderColor: t.border }]} onPress={() => signaling.send({ type: 'friend-cancel', toUserId: u.id })}>
          <Text style={{ color: t.textSub, fontSize: 12 }}>撤回</Text>
        </TouchableOpacity>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: { height: 50, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  title: { fontSize: 18, fontWeight: '700' },
  headerBtn: { fontSize: 14, fontWeight: '600' },
  searchWrap: { paddingHorizontal: 12, paddingVertical: 8 },
  search: { borderWidth: 1, borderRadius: 9, paddingHorizontal: 12, paddingVertical: 9, fontSize: 14 },
  searchBtn: { borderRadius: 9, paddingVertical: 12, alignItems: 'center', marginBottom: 12 },
  searchBtnText: { color: '#fff', fontSize: 15, fontWeight: '600' },
  pendingEntry: { flexDirection: 'row', alignItems: 'center', padding: 13, borderBottomWidth: StyleSheet.hairlineWidth },
  pendingText: { flex: 1, marginLeft: 10, fontSize: 15 },
  pendingBadge: { backgroundColor: '#ef4444', borderRadius: 9, minWidth: 18, height: 18, alignItems: 'center', justifyContent: 'center', marginRight: 8 },
  pendingBadgeText: { color: '#fff', fontSize: 11, fontWeight: '700' },
  row: { flexDirection: 'row', alignItems: 'center', padding: 12, borderBottomWidth: StyleSheet.hairlineWidth },
  name: { fontSize: 15, fontWeight: '600' },
  sub: { fontSize: 12, marginTop: 3 },
  onlineDot: { position: 'absolute', right: 0, bottom: 0, width: 11, height: 11, borderRadius: 6, backgroundColor: '#22c55e', borderWidth: 2, borderColor: '#fff' },
  addBtn: { borderWidth: 1, borderRadius: 8, paddingHorizontal: 14, paddingVertical: 6 },
  smallBtn: { borderWidth: 1, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 6 },
});
