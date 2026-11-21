/**
 * 聊聊（朋友圈）标签 —— 浏览/发布（文字+图片）/点赞/评论/删除。
 */
import React, { useEffect, useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, FlatList, TextInput, ActivityIndicator, Alert, ScrollView, Image,
} from 'react-native';
import { momentsService } from '../../services/moments';
import { pickGalleryImages, PickedMedia } from '../../services/media';
import { MomentPost } from '../../store';
import { LocalUser } from '../../storage';
import { config } from '../../config';
import { ThemeTokens, Avatar, EmptyState, ImageLightbox, ConfirmDialog } from '../../components/ui';

function fmtTime(ts: number): string {
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()} ${d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`;
}

export default function MomentsTab({ t, user }: { t: ThemeTokens; user: LocalUser }) {
  const [posts, setPosts] = useState<MomentPost[]>([]);
  const [loading, setLoading] = useState(true);
  const [base, setBase] = useState('');
  const [publishing, setPublishing] = useState(false);
  const [text, setText] = useState('');
  const [images, setImages] = useState<PickedMedia[]>([]);
  const [lightbox, setLightbox] = useState<string | null>(null);
  const [commentFor, setCommentFor] = useState<number | null>(null);
  const [commentText, setCommentText] = useState('');
  const [deleting, setDeleting] = useState<number | null>(null);

  useEffect(() => { config.getApiBase().then(setBase); }, []);

  const load = async () => {
    setLoading(true);
    try { const r = await momentsService.list(1, 30); setPosts(r.posts || []); }
    catch (e: any) { Alert.alert('加载失败', e?.message); }
    finally { setLoading(false); }
  };
  useEffect(() => { load(); }, []);

  const chooseImages = async () => {
    const picked = await pickGalleryImages(9 - images.length);
    if (picked.length) setImages((prev) => [...prev, ...picked].slice(0, 9));
  };

  const publish = async () => {
    if (!text.trim() && images.length === 0) { Alert.alert('提示', '说点什么或选张图片'); return; }
    setPublishing(true);
    try {
      const urls: string[] = [];
      for (const img of images) {
        const r = await momentsService.uploadImage(img.uri);
        urls.push(r.url);
      }
      await momentsService.publish(text.trim(), urls);
      setText(''); setImages([]);
      await load();
    } catch (e: any) { Alert.alert('发布失败', e?.message); }
    finally { setPublishing(false); }
  };

  const toggleLike = async (p: MomentPost) => {
    try {
      const r = await momentsService.like(p.id);
      // 服务端 likes 元素结构为 {userId, name}
      setPosts((arr) => arr.map((x) => x.id === p.id ? {
        ...x, liked: r.liked,
        likes: r.liked
          ? [...x.likes.filter((u: any) => u.userId !== user.id), { userId: user.id, name: user.name }]
          : x.likes.filter((u: any) => u.userId !== user.id),
      } : x));
    } catch (e: any) { Alert.alert('操作失败', e?.message); }
  };

  const submitComment = async (postId: number) => {
    if (!commentText.trim()) return;
    try {
      await momentsService.comment(postId, commentText.trim());
      setCommentText(''); setCommentFor(null);
      await load();
    } catch (e: any) { Alert.alert('评论失败', e?.message); }
  };

  const doDelete = async () => {
    if (deleting == null) return;
    try { await momentsService.deletePost(deleting); await load(); }
    catch (e: any) { Alert.alert('删除失败', e?.message); }
    finally { setDeleting(null); }
  };

  const resolveUrl = (u: string) => (/^\/api\//.test(u) ? `${base}${u}` : u);

  return (
    <View style={[styles.root, { backgroundColor: t.bg }]}>
      <View style={[styles.header, { backgroundColor: t.surface, borderBottomColor: t.border }]}>
        <Text style={[styles.title, { color: t.text }]}>聊聊</Text>
        <TouchableOpacity onPress={load}><Text style={{ color: t.primary, fontSize: 13 }}>刷新</Text></TouchableOpacity>
      </View>

      {/* 发布框 */}
      <View style={[styles.publish, { backgroundColor: t.surface }]}>
        <TextInput style={[styles.publishInput, { color: t.text, backgroundColor: t.surfaceAlt }]} value={text} onChangeText={setText} placeholder="分享此刻…" placeholderTextColor={t.textSub} multiline maxLength={2000} />
        {images.length > 0 && (
          <ScrollView horizontal style={styles.previewRow}>
            {images.map((img, i) => (
              <View key={i} style={styles.previewItem}>
                <Image source={{ uri: img.uri }} style={styles.previewImg} />
                <TouchableOpacity style={styles.removeImg} onPress={() => setImages((arr) => arr.filter((_, j) => j !== i))}><Text style={{ color: '#fff', fontSize: 12 }}>×</Text></TouchableOpacity>
              </View>
            ))}
          </ScrollView>
        )}
        <View style={styles.publishActions}>
          <TouchableOpacity onPress={chooseImages}><Text style={{ fontSize: 20 }}>🖼</Text></TouchableOpacity>
          <TouchableOpacity style={[styles.pubBtn, { backgroundColor: t.primary }]} onPress={publish} disabled={publishing}>
            {publishing ? <ActivityIndicator color="#fff" size="small" /> : <Text style={{ color: '#fff', fontSize: 13, fontWeight: '600' }}>发布</Text>}
          </TouchableOpacity>
        </View>
      </View>

      {loading ? <ActivityIndicator style={{ marginTop: 30 }} color={t.primary} /> : (
        <FlatList
          data={posts}
          keyExtractor={(p) => String(p.id)}
          renderItem={({ item }) => (
            <View style={[styles.post, { backgroundColor: t.surface }]}>
              <View style={styles.postHead}>
                <Avatar name={item.author || item.authorName} uri={item.authorAvatar} size={38} t={t} />
                <View style={{ flex: 1, marginLeft: 10 }}>
                  <Text style={[styles.author, { color: t.text }]}>{item.author || item.authorName}</Text>
                  <Text style={[styles.time, { color: t.textSub }]}>{fmtTime(item.createdAt)}</Text>
                </View>
                {item.userId === user.id && <TouchableOpacity onPress={() => setDeleting(item.id)}><Text style={{ color: t.textSub, fontSize: 12 }}>删除</Text></TouchableOpacity>}
              </View>
              {item.content ? <Text style={[styles.content, { color: t.text }]}>{item.content}</Text> : null}
              {item.images.length > 0 && (
                <View style={styles.grid}>
                  {item.images.map((u, i) => (
                    <TouchableOpacity key={i} onPress={() => setLightbox(resolveUrl(u))}>
                      <Image source={{ uri: resolveUrl(u) }} style={styles.gridImg} resizeMode="cover" />
                    </TouchableOpacity>
                  ))}
                </View>
              )}
              <View style={styles.actions}>
                <TouchableOpacity style={styles.action} onPress={() => toggleLike(item)}>
                  <Text style={{ color: item.liked ? '#ef4444' : t.textSub, fontSize: 13 }}>{item.liked ? '♥' : '♡'} {item.likes.length || ''}</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.action} onPress={() => setCommentFor(commentFor === item.id ? null : item.id)}>
                  <Text style={{ color: t.textSub, fontSize: 13 }}>💬 {item.comments.length || ''}</Text>
                </TouchableOpacity>
              </View>
              {item.comments.length > 0 && (
                <View style={[styles.comments, { backgroundColor: t.surfaceAlt }]}>
                  {item.comments.map((c) => (
                    <Text key={c.id} style={{ color: t.text, fontSize: 13, marginBottom: 3 }}>
                      <Text style={{ color: t.primary }}>{c.name}: </Text>{c.content}
                    </Text>
                  ))}
                </View>
              )}
              {commentFor === item.id && (
                <View style={styles.commentRow}>
                  <TextInput style={[styles.commentInput, { backgroundColor: t.surfaceAlt, color: t.text }]} value={commentText} onChangeText={setCommentText} placeholder="写评论…" placeholderTextColor={t.textSub} />
                  <TouchableOpacity onPress={() => submitComment(item.id)}><Text style={{ color: t.primary, fontWeight: '600' }}>发送</Text></TouchableOpacity>
                </View>
              )}
            </View>
          )}
          ListEmptyComponent={<EmptyState text="还没有动态，来发第一条吧" t={t} />}
        />
      )}
      <ImageLightbox uri={lightbox} onClose={() => setLightbox(null)} />
      <ConfirmDialog visible={deleting != null} title="删除动态" message="确定删除这条动态吗？" onConfirm={doDelete} onCancel={() => setDeleting(null)} t={t} />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: { height: 50, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  title: { fontSize: 18, fontWeight: '700' },
  publish: { padding: 12, borderBottomWidth: 6, borderBottomColor: 'rgba(0,0,0,0.04)' },
  publishInput: { borderRadius: 10, padding: 12, fontSize: 14, minHeight: 70, textAlignVertical: 'top' },
  previewRow: { marginTop: 8 },
  previewItem: { position: 'relative', marginRight: 8 },
  previewImg: { width: 76, height: 76, borderRadius: 8 },
  removeImg: { position: 'absolute', top: -6, right: -6, backgroundColor: 'rgba(0,0,0,0.6)', borderRadius: 10, width: 20, height: 20, alignItems: 'center', justifyContent: 'center' },
  publishActions: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 8 },
  pubBtn: { borderRadius: 16, paddingHorizontal: 20, paddingVertical: 8 },
  post: { padding: 14, marginBottom: 8 },
  postHead: { flexDirection: 'row', alignItems: 'center' },
  author: { fontSize: 15, fontWeight: '600' },
  time: { fontSize: 11, marginTop: 2 },
  content: { fontSize: 15, lineHeight: 21, marginTop: 10 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', marginTop: 10, gap: 4 },
  gridImg: { width: 78, height: 78, borderRadius: 6 },
  actions: { flexDirection: 'row', borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: '#eee', marginTop: 10, paddingTop: 8 },
  action: { flex: 1, alignItems: 'center' },
  comments: { borderRadius: 8, padding: 10, marginTop: 8 },
  commentRow: { flexDirection: 'row', alignItems: 'center', marginTop: 8, gap: 8 },
  commentInput: { flex: 1, borderRadius: 16, paddingHorizontal: 12, paddingVertical: 8, fontSize: 13 },
});
