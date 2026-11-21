/**
 * 聊聊（朋友圈）—— 卡片化 Feed / 发布文字+多图 / 点赞 / 评论 / 删除 /
 * 多图灯箱 / 下拉刷新 / 上拉分页 / 骨架与空态。
 */
import React, { useEffect, useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, FlatList, TextInput, ActivityIndicator,
  Image, RefreshControl, Alert,
} from 'react-native';
import {
  Heart, Image as ImageIcon, MessageSquare, RefreshCw, Send, Trash2, X,
} from 'lucide-react-native';
import { momentsService } from '../../services/moments';
import { pickGalleryImages, PickedMedia } from '../../services/media';
import { MomentPost } from '../../store';
import { LocalUser } from '../../storage';
import { config } from '../../config';
import { ThemeTokens, Avatar, EmptyState, ImageLightbox, ConfirmDialog, ListSkeleton, IconButton } from '../../components/ui';
import { radii, spacing } from '../../theme';

const PAGE_SIZE = 10;

function fmtTime(ts: number): string {
  const d = new Date(ts);
  return `${d.getMonth() + 1}月${d.getDate()}日 ${d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`;
}

/** 带占位 / 失败兜底的 Feed 图片 */
function PostImage({ uri, style, t }: { uri: string; style: any; t: ThemeTokens }) {
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  return (
    <View style={[style, { backgroundColor: t.surfaceAlt, overflow: 'hidden' }]}>
      {failed ? (
        <View style={styles.imgFailed}><ImageIcon size={20} color={t.textSub} /></View>
      ) : (
        <>
          <Image source={{ uri }} style={StyleSheet.absoluteFill} resizeMode="cover"
            onLoadEnd={() => setLoading(false)} onError={() => { setLoading(false); setFailed(true); }} />
          {loading ? <ActivityIndicator size="small" color={t.primary} style={styles.imgLoading} /> : null}
        </>
      )}
    </View>
  );
}

export default function MomentsTab({ t, user }: { t: ThemeTokens; user: LocalUser }) {
  const [posts, setPosts] = useState<MomentPost[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(true);
  const [base, setBase] = useState('');
  const [publishing, setPublishing] = useState(false);
  const [text, setText] = useState('');
  const [images, setImages] = useState<PickedMedia[]>([]);
  const [lightbox, setLightbox] = useState<{ images: string[]; index: number } | null>(null);
  const [commentFor, setCommentFor] = useState<number | null>(null);
  const [commentText, setCommentText] = useState('');
  const [commentBusy, setCommentBusy] = useState(false);
  const [deleting, setDeleting] = useState<number | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [likeBusy, setLikeBusy] = useState<number[]>([]);

  useEffect(() => { config.getApiBase().then(setBase); }, []);

  const resolveUrl = (u: string) => (/^\/api\//.test(u) ? `${base}${u}` : u);

  const load = async (p = 1, append = false) => {
    if (p === 1 && !append) setLoading(true);
    else setLoadingMore(true);
    try {
      const r = await momentsService.list(p, PAGE_SIZE);
      const incoming = r.posts || [];
      setPosts((prev) => (append ? [...prev, ...incoming] : incoming));
      setPage(p);
      setHasMore(incoming.length >= PAGE_SIZE);
    } catch (e: any) {
      Alert.alert('加载失败', e?.message || '请稍后重试');
    } finally {
      setLoading(false); setLoadingMore(false); setRefreshing(false);
    }
  };
  useEffect(() => { load(1); }, []);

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
      await load(1);
    } catch (e: any) { Alert.alert('发布失败', e?.message || '请稍后重试'); }
    finally { setPublishing(false); }
  };

  const toggleLike = async (p: MomentPost) => {
    if (likeBusy.includes(p.id)) return;
    setLikeBusy((arr) => [...arr, p.id]);
    try {
      const r = await momentsService.like(p.id);
      setPosts((arr) => arr.map((x) => x.id === p.id ? {
        ...x, liked: r.liked,
        likes: r.liked
          ? [...x.likes.filter((u: any) => u.userId !== user.id), { userId: user.id, name: user.name }]
          : x.likes.filter((u: any) => u.userId !== user.id),
      } : x));
    } catch (e: any) { Alert.alert('操作失败', e?.message); }
    finally { setLikeBusy((arr) => arr.filter((id) => id !== p.id)); }
  };

  const submitComment = async (postId: number) => {
    if (!commentText.trim() || commentBusy) return;
    setCommentBusy(true);
    try {
      await momentsService.comment(postId, commentText.trim());
      setCommentText(''); setCommentFor(null);
      await load(1);
    } catch (e: any) { Alert.alert('评论失败', e?.message); }
    finally { setCommentBusy(false); }
  };

  const doDelete = async () => {
    if (deleting == null) return;
    setDeleteBusy(true);
    try { await momentsService.deletePost(deleting); await load(1); }
    catch (e: any) { Alert.alert('删除失败', e?.message); }
    finally { setDeleteBusy(false); setDeleting(null); }
  };

  const authorOf = (p: MomentPost) => p.author || p.authorName || '用户';

  return (
    <View style={[styles.root, { backgroundColor: t.bg }]}>
      <View style={[styles.header, { backgroundColor: t.surface, borderBottomColor: t.border }]}>
        <View>
          <Text style={[styles.title, { color: t.text }]}>聊聊</Text>
          <Text style={[styles.subtitle, { color: t.textSub }]}>分享此刻的想法</Text>
        </View>
        <IconButton icon={RefreshCw} onPress={() => { setRefreshing(true); load(1); }} t={t}
          size={19} label="刷新动态" />
      </View>

      {/* 发布区 */}
      <View style={[styles.publish, { backgroundColor: t.surface, borderBottomColor: t.border }]}>
        <View style={styles.publishHead}>
          <Avatar name={user.name} uri={user.avatarUrl} size={38} t={t} />
          <TextInput
            style={[styles.publishInput, { color: t.text, backgroundColor: t.surfaceAlt, borderColor: t.border }]}
            value={text} onChangeText={setText} placeholder="分享此刻…" placeholderTextColor={t.textSub}
            multiline maxLength={2000}
          />
        </View>
        {images.length > 0 ? (
          <View style={styles.previewRow}>
            {images.map((img, i) => (
              <View key={`${img.uri}-${i}`} style={styles.previewItem}>
                <PostImage uri={img.uri} style={styles.previewImg} t={t} />
                <TouchableOpacity style={styles.removeImg} onPress={() => setImages((arr) => arr.filter((_, j) => j !== i))}>
                  <X size={12} color="#fff" />
                </TouchableOpacity>
              </View>
            ))}
          </View>
        ) : null}
        <View style={styles.publishActions}>
          <TouchableOpacity style={styles.addImage} onPress={chooseImages} disabled={images.length >= 9}>
            <ImageIcon size={19} color={t.primary} />
            <Text style={{ color: t.textSub, fontSize: 12 }}>{images.length}/9</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.pubBtn, { backgroundColor: (!text.trim() && images.length === 0) || publishing ? t.border : t.primary }]}
            onPress={publish} disabled={publishing || (!text.trim() && images.length === 0)}
          >
            {publishing ? <ActivityIndicator color="#fff" size="small" />
              : <><Send size={15} color="#fff" /><Text style={styles.pubText}>发布</Text></>}
          </TouchableOpacity>
        </View>
      </View>

      {loading ? <ListSkeleton rows={4} t={t} avatar /> : posts.length === 0 ? (
        <EmptyState text="还没有动态，来发第一条吧" t={t} icon={MessageSquare} />
      ) : (
        <FlatList
          data={posts}
          keyExtractor={(p) => String(p.id)}
          renderItem={({ item }) => (
            <View style={[styles.post, { backgroundColor: t.surface, borderColor: t.border }]}>
              <View style={styles.postHead}>
                <Avatar name={authorOf(item)} uri={item.authorAvatar} size={40} online={item.userId === user.id} t={t} />
                <View style={{ flex: 1, marginLeft: 10 }}>
                  <Text style={[styles.author, { color: t.text }]}>{authorOf(item)}</Text>
                  <Text style={[styles.time, { color: t.textSub }]}>{fmtTime(item.createdAt)}</Text>
                </View>
                {item.userId === user.id ? (
                  <IconButton icon={Trash2} onPress={() => setDeleting(item.id)} t={t} color={t.textSub} size={18} label="删除动态" />
                ) : null}
              </View>
              {item.content ? <Text style={[styles.content, { color: t.text }]}>{item.content}</Text> : null}
              {item.images.length > 0 ? (
                <View style={styles.grid}>
                  {item.images.map((u, i) => (
                    <TouchableOpacity
                      key={`${u}-${i}`}
                      activeOpacity={0.8}
                      onPress={() => setLightbox({ images: item.images.map(resolveUrl), index: i })}
                    >
                      <PostImage uri={resolveUrl(u)} style={styles.gridImg} t={t} />
                    </TouchableOpacity>
                  ))}
                </View>
              ) : null}
              <View style={[styles.actions, { borderTopColor: t.border }]}>
                <TouchableOpacity style={styles.action} disabled={likeBusy.includes(item.id)} onPress={() => toggleLike(item)}>
                  <Heart size={18} color={item.liked ? t.danger : t.textSub} fill={item.liked ? t.danger : 'none'} />
                  <Text style={[styles.actionText, { color: item.liked ? t.danger : t.textSub }]}>{item.likes.length || '赞'}</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.action} onPress={() => setCommentFor(commentFor === item.id ? null : item.id)}>
                  <MessageSquare size={18} color={t.textSub} />
                  <Text style={[styles.actionText, { color: t.textSub }]}>{item.comments.length || '评论'}</Text>
                </TouchableOpacity>
              </View>
              {item.comments.length > 0 ? (
                <View style={[styles.comments, { backgroundColor: t.surfaceAlt }]}>
                  {item.comments.map((c) => (
                    <Text key={c.id} style={[styles.commentItem, { color: t.text }]}>
                      <Text style={{ color: t.primary, fontWeight: '600' }}>{c.name}：</Text>{c.content}
                    </Text>
                  ))}
                </View>
              ) : null}
              {commentFor === item.id ? (
                <View style={styles.commentRow}>
                  <TextInput
                    style={[styles.commentInput, { backgroundColor: t.surfaceAlt, color: t.text, borderColor: t.border }]}
                    value={commentText} onChangeText={setCommentText} placeholder="写评论…" placeholderTextColor={t.textSub}
                    onSubmitEditing={() => submitComment(item.id)} returnKeyType="send"
                  />
                  <TouchableOpacity onPress={() => submitComment(item.id)} disabled={commentBusy || !commentText.trim()}>
                    {commentBusy ? <ActivityIndicator size="small" color={t.primary} />
                      : <Text style={{ color: t.primary, fontWeight: '600', fontSize: 13 }}>发送</Text>}
                  </TouchableOpacity>
                </View>
              ) : null}
            </View>
          )}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); load(1); }} tintColor={t.primary} />}
          onEndReached={() => { if (hasMore && !loadingMore) load(page + 1, true); }}
          onEndReachedThreshold={0.5}
          ListFooterComponent={loadingMore ? <ActivityIndicator style={{ padding: 16 }} color={t.primary} />
            : hasMore ? undefined : <Text style={{ color: t.textSub, fontSize: 11, textAlign: 'center', padding: 16 }}>已经到底了</Text>}
        />
      )}

      <ImageLightbox images={lightbox?.images} index={lightbox?.index ?? 0}
        onClose={() => setLightbox(null)} />
      <ConfirmDialog visible={deleting != null} title="删除动态" message="确定删除这条动态吗？"
        loading={deleteBusy} destructive onConfirm={doDelete} onCancel={() => setDeleting(null)} t={t} />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: { minHeight: 62, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 18, paddingTop: 6, borderBottomWidth: StyleSheet.hairlineWidth },
  title: { fontSize: 20, fontWeight: '700' },
  subtitle: { fontSize: 11, marginTop: 2 },
  publish: { padding: spacing.md, borderBottomWidth: 6 },
  publishHead: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  publishInput: { flex: 1, borderWidth: 1, borderRadius: radii.md, padding: 11, fontSize: 14, minHeight: 76, textAlignVertical: 'top' },
  previewRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 10, paddingLeft: 48 },
  previewItem: { position: 'relative' },
  previewImg: { width: 68, height: 68, borderRadius: radii.sm },
  removeImg: { position: 'absolute', top: -6, right: -6, width: 20, height: 20, borderRadius: 10, backgroundColor: 'rgba(0,0,0,0.6)', alignItems: 'center', justifyContent: 'center' },
  publishActions: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 10, paddingLeft: 48 },
  addImage: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 6 },
  pubBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, borderRadius: radii.pill, paddingHorizontal: 18, paddingVertical: 9, minHeight: 36 },
  pubText: { color: '#fff', fontSize: 13, fontWeight: '600' },
  post: { borderRadius: radii.lg, borderWidth: StyleSheet.hairlineWidth, padding: 14, marginHorizontal: spacing.md, marginBottom: 10 },
  postHead: { flexDirection: 'row', alignItems: 'center' },
  author: { fontSize: 15, fontWeight: '600' },
  time: { fontSize: 11, marginTop: 2 },
  content: { fontSize: 14, lineHeight: 21, marginTop: 10 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 4, marginTop: 10 },
  gridImg: { width: '31.5%', aspectRatio: 1, borderRadius: 6 },
  imgFailed: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  imgLoading: { position: 'absolute', alignSelf: 'center', top: '40%' },
  actions: { flexDirection: 'row', borderTopWidth: StyleSheet.hairlineWidth, marginTop: 12, paddingTop: 8 },
  action: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingVertical: 4 },
  actionText: { fontSize: 12 },
  comments: { borderRadius: radii.sm, padding: 10, marginTop: 8 },
  commentItem: { fontSize: 13, lineHeight: 19, marginBottom: 3 },
  commentRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 10 },
  commentInput: { flex: 1, borderWidth: 1, borderRadius: radii.pill, paddingHorizontal: 14, paddingVertical: 8, fontSize: 13 },
});
