/**
 * RN 0.88 原生 API 兼容补丁（postinstall 自动执行，幂等）：
 * 1) react-native-audio-recorder-player 3.x 引用了基类已移除的 currentActivity / applicationContext。
 * 2) react-native-document-picker 9.3.1 引用了 RN 已删除的 GuardedResultAsyncTask。
 * 两处都不影响 JS 契约，只替换原生实现中的过时引用。
 */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', 'node_modules');

function patch(rel, pairs, tag) {
  const file = path.join(root, rel);
  if (!fs.existsSync(file)) {
    console.log(`[${tag}] 未安装，跳过`);
    return;
  }
  let src = fs.readFileSync(file, 'utf8');
  let changed = false;
  for (const [from, to] of pairs) {
    if (to && src.includes(to)) continue; // 已修补或本来就是新写法
    if (from === 'import com.facebook.react.bridge.GuardedResultAsyncTask;\n') {
      const re = /^\s*import com\.facebook\.react\.bridge\.GuardedResultAsyncTask;\s*$/m;
      if (re.test(src)) {
        src = src.replace(re, '');
        changed = true;
      }
      continue;
    }
    if (src.includes(from)) {
      src = src.split(from).join(to);
      changed = true;
    }
  }
  if (changed) {
    fs.writeFileSync(file, src, 'utf8');
    console.log(`[${tag}] 已修补 ${path.basename(file)}`);
  } else {
    console.log(`[${tag}] 无需修补`);
  }
}

patch(
  'react-native-audio-recorder-player/android/src/main/java/com/dooboolab.audiorecorderplayer/RNAudioRecorderPlayerModule.kt',
  [
    ['(currentActivity)!!', '(reactContext.currentActivity)!!'],
    ['currentActivity!!.applicationContext', 'reactContext.applicationContext'],
  ],
  'patch-rn088-audio',
);

patch(
  'react-native-document-picker/android/src/main/java/com/reactnativedocumentpicker/RNDocumentPickerModule.java',
  [
    ['import com.facebook.react.bridge.GuardedResultAsyncTask;\n', ''],
    ['import android.content.Context;\n', 'import android.content.Context;\nimport android.os.AsyncTask;\n'],
    ['extends GuardedResultAsyncTask<ReadableArray>', 'extends AsyncTask<Void, Void, ReadableArray>'],
    ['super(reactContext.getExceptionHandler());', 'super();'],
    ['protected ReadableArray doInBackgroundGuarded()', 'protected ReadableArray doInBackground(Void... voids)'],
    ['protected void onPostExecuteGuarded(ReadableArray readableArray)', 'protected void onPostExecute(ReadableArray readableArray)'],
  ],
  'patch-rn088-docpicker',
);
