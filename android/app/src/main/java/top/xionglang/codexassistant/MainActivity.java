package top.xionglang.codexassistant;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.text.InputType;
import android.view.Gravity;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.CompoundButton;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Spinner;
import android.widget.ArrayAdapter;
import android.widget.AdapterView;
import android.widget.TextView;
import android.widget.Toast;
import android.widget.Switch;

import java.net.HttpURLConnection;
import java.net.URL;

public class MainActivity extends Activity {
    private static final int FILE_CHOOSER_REQUEST = 1001;
    private static final int PERMISSION_REQUEST = 1002;
    private static final String PREFS_NAME = "codex_assistant";
    private static final String PREF_DEVICE = "selected_device";
    private static final String PREF_TOKEN_PREFIX = "device_token_";
    private static final String PREF_SESSION_DEVICE = "session_device";
    private static final String PREF_SESSION_TOKEN = "session_token";
    private static final String PREF_SESSION_ACTIVE = "session_active";
    private static final String DEVICE_NOTEBOOK = "notebook";
    private static final String DEVICE_DESKTOP = "desktop";

    private WebView webView;
    private ValueCallback<Uri[]> filePathCallback;
    private String currentDevice = "";
    private String pickerDevice = DEVICE_NOTEBOOK;
    private TextView statusDotView;
    private TextView statusTextView;
    private EditText loginTokenInput;
    private Switch loginRememberSwitch;
    private LinearLayout notebookCard;
    private LinearLayout desktopCard;
    private TextView notebookStatusDot;
    private TextView notebookStatusText;
    private TextView desktopStatusDot;
    private TextView desktopStatusText;
    private Button loginActionButton;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        requestWindowFeature(Window.FEATURE_NO_TITLE);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        setupWebView();
        requestHelpfulPermissions();
        if (savedInstanceState == null) {
            openLastSessionOrShowPicker();
        } else {
            webView.restoreState(savedInstanceState);
            currentDevice = getPreferences().getString(PREF_DEVICE, "");
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void setupWebView() {
        webView = new WebView(this);
        webView.setBackgroundColor(Color.WHITE);
        setContentView(webView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setAllowFileAccess(true);
        settings.setAllowContentAccess(true);
        settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            settings.setSafeBrowsingEnabled(true);
        }

        CookieManager cookieManager = CookieManager.getInstance();
        cookieManager.setAcceptCookie(true);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            cookieManager.setAcceptThirdPartyCookies(webView, true);
        }
        webView.addJavascriptInterface(new NativeBridge(), "CodexNative");

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String scheme = uri.getScheme();
                if ("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme)) {
                    return false;
                }
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri));
                } catch (Exception ignored) {
                    Toast.makeText(MainActivity.this, "无法打开链接", Toast.LENGTH_SHORT).show();
                }
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                applyDefaultLightTheme();
                injectLightComposerFix();
                injectFileAttachmentCompatibility();
                injectQueueGuideCompatibility();
                injectRemoteProjectScrollFix();
                injectNativeLogoutButton();
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView webView, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (filePathCallback != null) {
                    filePathCallback.onReceiveValue(null);
                }
                filePathCallback = callback;
                Intent intent;
                try {
                    intent = params.createIntent();
                } catch (Exception error) {
                    intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                    intent.addCategory(Intent.CATEGORY_OPENABLE);
                }
                intent.setType("*/*");
                intent.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{
                        "image/*", "application/pdf", "application/zip", "text/plain", "text/markdown",
                        "text/csv", "application/json", "application/octet-stream",
                        "application/msword", "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                        "application/vnd.ms-excel", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                        "application/vnd.ms-powerpoint", "application/vnd.openxmlformats-officedocument.presentationml.presentation"
                });
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                try {
                    startActivityForResult(intent, FILE_CHOOSER_REQUEST);
                } catch (Exception error) {
                    filePathCallback = null;
                    Toast.makeText(MainActivity.this, "没有可用的文件选择器", Toast.LENGTH_SHORT).show();
                    return false;
                }
                return true;
            }
        });
    }

    private void applyDefaultLightTheme() {
        if (webView == null) return;
        String script = "(function(){try{"
                + "var migration='codexNative.defaultLight.v3';"
                + "if(!localStorage.getItem(migration)){"
                + "localStorage.setItem('codexMini.themeLight.v1','1');"
                + "localStorage.setItem(migration,'1');"
                + "document.documentElement.classList.add('theme-light');"
                + "location.reload();"
                + "}"
                + "}catch(e){}})();";
        webView.evaluateJavascript(script, null);
    }

    private void injectLightComposerFix() {
        if (webView == null) return;
        String script = "(function(){try{"
                + "var id='codex-native-light-composer-fix';"
                + "if(document.getElementById(id))return;"
                + "var s=document.createElement('style');s.id=id;"
                + "s.textContent='.theme-light .composer,.composer{background:#fff!important;border-color:rgba(40,96,210,.20)!important;box-shadow:0 8px 24px rgba(38,70,130,.08)!important}'"
                + "+'.theme-light .composer textarea,.composer textarea{color:#18181b!important;-webkit-text-fill-color:#18181b!important;caret-color:#2563eb!important;background:transparent!important}'"
                + "+'.theme-light .composer textarea::placeholder,.composer textarea::placeholder{color:#9ca3af!important;-webkit-text-fill-color:#9ca3af!important}'"
                + "+'.theme-light .composer .icon-btn,.composer .icon-btn{color:#64748b!important}';"
                + "document.head.appendChild(s);"
                + "}catch(e){}})();";
        webView.evaluateJavascript(script, null);
    }

    private void injectFileAttachmentCompatibility() {
        if (webView == null) return;
        String script = "(function(){try{"
                + "var input=document.getElementById('file-input');if(!input)return;"
                + "input.accept='image/*,.pdf,.zip,.txt,.md,.csv,.json,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.py,.js,.ts,.java,.c,.cpp,.h,.xml,.yaml,.yml,.log,application/octet-stream';"
                + "if(window.__codexNativeFileCompat)return;window.__codexNativeFileCompat=true;"
                + "var style=document.createElement('style');style.textContent='.attachment-chip.native-file-chip{width:auto;max-width:68vw;min-height:46px;padding:8px 34px 8px 11px;display:flex;align-items:center;gap:8px;background:var(--panel-2);border:1px solid var(--line)}.native-file-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;color:var(--text)}.native-bubble-file{display:flex;align-items:center;gap:8px;max-width:76vw;margin-top:7px;padding:10px 12px;border:1px solid var(--line);border-radius:12px;background:var(--panel-2);color:var(--text);text-decoration:none}.native-bubble-file-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;font-weight:650}';document.head.appendChild(style);"
                + "if(typeof addFilesToPending==='function')return;"
                + "input.addEventListener('change',async function(e){var files=Array.from(input.files||[]);if(!files.length)return;e.stopImmediatePropagation();try{for(var i=0;i<files.length;i++){var f=files[i];var data=await new Promise(function(resolve,reject){var r=new FileReader();r.onload=function(){resolve(r.result)};r.onerror=function(){reject(r.error)};r.readAsDataURL(f)});pendingAttachments.push({name:f.name||('attachment-'+Date.now()),type:f.type||'application/octet-stream',dataUrl:data});}renderAttachmentTray();if(typeof handleComposerDraftInput==='function')handleComposerDraftInput();if(typeof setNotice==='function')setNotice('已添加 '+files.length+' 个附件，发送后会同步到桌面 Codex','ok');}catch(err){if(typeof setNotice==='function')setNotice(err.message||'读取附件失败','error');}input.value='';},true);"
                + "var oldRender=renderAttachmentTray;renderAttachmentTray=function(){oldRender();var chips=document.querySelectorAll('#attachment-tray .attachment-chip');pendingAttachments.forEach(function(item,i){if(String(item.type||'').indexOf('image/')===0)return;var chip=chips[i];if(!chip)return;chip.classList.add('native-file-chip');var img=chip.querySelector('img');if(img){var label=document.createElement('span');label.className='native-file-name';label.textContent='📄 '+(item.name||'文件');img.replaceWith(label);}})};"
                + "appendImagesToBubble=function(message,items){(items||[]).forEach(function(item){var src=item.dataUrl||(typeof withToken==='function'?withToken(item.previewPath||item.url||item.downloadPath||''):(item.previewPath||item.url||item.downloadPath||''));var image=String(item.type||item.mime||'').indexOf('image/')===0||item.kind==='image';if(image&&src){var img=document.createElement('img');img.className='attachment-preview';img.src=src;img.alt=item.name||'图片';message.bubble.appendChild(img);return;}var card=document.createElement(src?'a':'div');card.className='native-bubble-file';if(src){card.href=src;card.download=item.name||'attachment';}var icon=document.createElement('span');icon.textContent='📄';var name=document.createElement('span');name.className='native-bubble-file-name';name.textContent=item.name||'文件附件';card.append(icon,name);message.bubble.appendChild(card);});};"
                + "}catch(e){}})();";
        webView.evaluateJavascript(script, null);
    }

    private void injectQueueGuideCompatibility() {
        if (webView == null) return;
        String script = "(function(){try{"
                + "if(document.getElementById('queued-guide'))return;var bar=document.getElementById('queued-send');if(!bar)return;"
                + "var style=document.createElement('style');style.textContent='.native-queue-guide{flex:0 0 auto;border:1px solid rgba(20,122,76,.25);border-radius:999px;padding:6px 11px;background:#e9f8f1;color:#147a4c;font-size:12px;font-weight:760}.native-queue-guide:disabled{opacity:.45}';document.head.appendChild(style);"
                + "var btn=document.createElement('button');btn.id='queued-guide';btn.type='button';btn.className='native-queue-guide';btn.textContent='引导';bar.appendChild(btn);"
                + "btn.addEventListener('click',async function(e){e.preventDefault();e.stopPropagation();var item=queuedSends&&queuedSends[0];if(!item)return;btn.disabled=true;try{var res=await fetchApi('/queue-promote',{method:'POST',headers:{'content-type':'application/json','x-mobile-typer-token':token},body:JSON.stringify({threadId:selectedThreadId,queueIndex:0,queueText:item.text||item.summary||''}),apiTimeoutMs:15000,routeSwitchQuiet:true});var data=await res.json().catch(function(){return {}});if(!res.ok||data.ok===false)throw new Error(data.message||'引导失败');queuedSends.shift();renderQueuedSends();setNotice('已引导，Codex 会立即按补充指令继续处理','ok');}catch(err){setNotice(err.message||'引导失败','error');}finally{btn.disabled=false;}});"
                + "var syncing=false;setInterval(async function(){if(syncing||!selectedThreadId||(!activeAssistant&&!pollTimer&&!(queuedSends&&queuedSends.length)))return;syncing=true;try{var res=await fetchApi('/queue-list',{method:'POST',headers:{'content-type':'application/json','x-mobile-typer-token':token},body:JSON.stringify({threadId:selectedThreadId}),apiTimeoutMs:8000,routeSwitchQuiet:true});var data=await res.json().catch(function(){return {}});if(res.ok&&data.ok!==false&&Array.isArray(data.items)){var sending=(queuedSends||[]).filter(function(x){return x.state==='sending'});var remote=data.items.map(function(row,i){var text=String(row.text||'').trim();return {id:'remote-'+i+'-'+text.slice(0,20),text:text,attachments:[],summary:text||('待发送 '+(i+1)),state:'queued',commandKind:typeof commandKindForText==='function'?commandKindForText(text):''}});queuedSends=发送去重(sending,remote);renderQueuedSends();}}catch(err){}finally{syncing=false;}},2200);"
                + "function 发送去重(sending,remote){var seen={};return sending.concat(remote).filter(function(item){var k=String(item.text||item.summary||'');if(seen[k])return false;seen[k]=1;return true;});}"
                + "}catch(e){}})();";
        webView.evaluateJavascript(script, null);
    }

    private void injectRemoteProjectScrollFix() {
        if (webView == null) return;
        String script = "(function(){try{"
                + "if(window.__codexNativeRemoteProjectScrollFix)return;window.__codexNativeRemoteProjectScrollFix=true;"
                + "var style=document.createElement('style');style.textContent='.remote-project-modal{touch-action:pan-y!important}.remote-project-card{height:min(88dvh,780px)!important;max-height:calc(100dvh - 28px)!important;display:flex!important;flex-direction:column!important;overflow:hidden!important;min-height:0!important}.remote-project-list{flex:1 1 0!important;min-height:0!important;height:auto!important;max-height:none!important;overflow-y:scroll!important;overflow-x:hidden!important;-webkit-overflow-scrolling:touch!important;touch-action:pan-y!important;overscroll-behavior:contain!important;contain:content!important}.remote-project-row{touch-action:pan-y!important}.remote-project-actions{flex:0 0 auto!important}';document.head.appendChild(style);"
                + "var startY=0,lastY=0,moved=false;"
                + "function listFor(t){return t&&t.closest?t.closest('#remote-project-list,.remote-project-list'):null;}"
                + "document.addEventListener('touchstart',function(e){var l=listFor(e.target);if(!l||!e.touches||e.touches.length!==1)return;startY=e.touches[0].clientY;lastY=startY;moved=false;},{passive:true,capture:true});"
                + "document.addEventListener('touchmove',function(e){var l=listFor(e.target);if(!l||!e.touches||e.touches.length!==1)return;var y=e.touches[0].clientY;var d=lastY-y;lastY=y;if(Math.abs(d)<1)return;var max=Math.max(0,l.scrollHeight-l.clientHeight);var next=Math.max(0,Math.min(max,l.scrollTop+d));l.scrollTop=next;moved=moved||Math.abs(startY-y)>8;if(e.cancelable)e.preventDefault();e.stopPropagation();},{passive:false,capture:true});"
                + "document.addEventListener('click',function(e){if(moved&&listFor(e.target)){e.preventDefault();e.stopPropagation();moved=false;}},true);"
                + "}catch(e){}})();";
        webView.evaluateJavascript(script, null);
    }

    private final class NativeBridge {
        @JavascriptInterface
        public void logoutDevice() {
            runOnUiThread(() -> logoutToDevicePicker());
        }
    }

    private void injectNativeLogoutButton() {
        if (webView == null) return;
        String script = "(function(){"
                + "if(window.__codexNativeLogoutInjected)return;"
                + "window.__codexNativeLogoutInjected=true;"
                + "function callLogout(){try{window.CodexNative.logoutDevice();}catch(e){}}"
                + "function add(){"
                + "var card=document.getElementById('settings-menu-card');"
                + "if(!card||card.querySelector('[data-native-logout-device]'))return;"
                + "if(!card.classList.contains('is-open'))return;"
                + "var txt=card.textContent||'';"
                + "if(txt.indexOf('设置')<0&&txt.indexOf('连接')<0&&txt.indexOf('安全')<0)return;"
                + "var btn=document.createElement('button');"
                + "btn.type='button';"
                + "btn.setAttribute('data-native-logout-device','1');"
                + "btn.className='settings-home-card';"
                + "btn.style.marginTop='10px';"
                + "btn.style.width='100%';"
                + "btn.style.border='1px solid rgba(239,68,68,.25)';"
                + "btn.style.color='#ef4444';"
                + "btn.textContent='退出设备';"
                + "btn.onclick=callLogout;"
                + "card.appendChild(btn);"
                + "}"
                + "try{new MutationObserver(add).observe(document.documentElement,{childList:true,subtree:true,characterData:true});}catch(e){}"
                + "setInterval(add,1200);"
                + "add();"
                + "})();";
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.KITKAT) {
            webView.evaluateJavascript(script, null);
        } else {
            webView.loadUrl("javascript:" + script);
        }
    }

    private SharedPreferences getPreferences() {
        return getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
    }

    private String getDeviceUrl(String device) {
        if (DEVICE_DESKTOP.equals(device)) {
            return getString(R.string.codex_url_desktop);
        }
        return getString(R.string.codex_url_notebook);
    }

    private String getSavedToken(String device) {
        return getPreferences().getString(PREF_TOKEN_PREFIX + device, "");
    }

    private void openLastSessionOrShowPicker() {
        SharedPreferences prefs = getPreferences();
        boolean active = prefs.getBoolean(PREF_SESSION_ACTIVE, false);
        String device = prefs.getString(PREF_SESSION_DEVICE, "");
        String token = prefs.getString(PREF_SESSION_TOKEN, "");
        if (active && token != null && !token.isEmpty() &&
                (DEVICE_NOTEBOOK.equals(device) || DEVICE_DESKTOP.equals(device))) {
            currentDevice = device;
            setupWebView();
            webView.loadUrl(buildDeviceUrl(device, token));
            return;
        }
        showDevicePicker();
    }

    private String buildDeviceUrl(String device, String token) {
        Uri base = Uri.parse(getDeviceUrl(device));
        Uri.Builder builder = base.buildUpon();
        builder.appendQueryParameter("token", token);
        builder.appendQueryParameter("theme", "light");
        builder.appendQueryParameter("followDesktop", "1");
        return builder.build().toString();
    }

    private void openDevice(String device, String token, boolean remember) {
        currentDevice = device;
        SharedPreferences.Editor editor = getPreferences().edit()
                .putString(PREF_DEVICE, device)
                .putBoolean(PREF_SESSION_ACTIVE, true)
                .putString(PREF_SESSION_DEVICE, device)
                .putString(PREF_SESSION_TOKEN, token);
        if (remember) {
            editor.putString(PREF_TOKEN_PREFIX + device, token);
        } else {
            editor.remove(PREF_TOKEN_PREFIX + device);
        }
        editor.apply();
        setupWebView();
        webView.loadUrl(buildDeviceUrl(device, token));
    }

    private void logoutToDevicePicker() {
        getPreferences().edit()
                .putBoolean(PREF_SESSION_ACTIVE, false)
                .remove(PREF_SESSION_DEVICE)
                .remove(PREF_SESSION_TOKEN)
                .apply();
        currentDevice = "";
        if (webView != null) {
            webView.stopLoading();
            webView.clearHistory();
        }
        showDevicePicker();
    }

    private TextView makeText(String text, float sizeSp, int color, int style) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextSize(sizeSp);
        view.setTextColor(color);
        view.setGravity(Gravity.CENTER);
        view.setTypeface(null, style);
        return view;
    }

    private GradientDrawable rounded(int color, float radiusDp) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setColor(color);
        drawable.setCornerRadius(dp(radiusDp));
        return drawable;
    }

    private GradientDrawable roundedStroke(int color, int strokeColor, float radiusDp, float strokeDp) {
        GradientDrawable drawable = rounded(color, radiusDp);
        drawable.setStroke(dp(strokeDp), strokeColor);
        return drawable;
    }

    private GradientDrawable gradient(int startColor, int endColor, float radiusDp) {
        GradientDrawable drawable = new GradientDrawable(
                GradientDrawable.Orientation.TL_BR,
                new int[] { startColor, endColor }
        );
        drawable.setCornerRadius(dp(radiusDp));
        return drawable;
    }

    private int dp(float value) {
        return (int) (value * getResources().getDisplayMetrics().density + 0.5f);
    }

    private String getDeviceTitle(String device) {
        return DEVICE_DESKTOP.equals(device) ? "实验室台式机" : "笔记本";
    }

    private String getDeviceHost(String device) {
        Uri uri = Uri.parse(getDeviceUrl(device));
        return uri.getHost() == null ? "" : uri.getHost();
    }

    private TextView makeFieldLabel(String text) {
        TextView label = new TextView(this);
        label.setText(text);
        label.setTextColor(Color.rgb(86, 95, 116));
        label.setTextSize(13);
        label.setTypeface(null, android.graphics.Typeface.BOLD);
        return label;
    }

    private void updateStatusViews(String status, int color) {
        if (statusDotView != null) {
            statusDotView.setTextColor(color);
        }
        if (statusTextView != null) {
            statusTextView.setText(status);
            statusTextView.setTextColor(color);
        }
    }

    private int statusColorForCode(int code) {
        if (code >= 200 && code < 300) return Color.rgb(16, 185, 129);
        if (code == 0) return Color.rgb(245, 158, 11);
        return Color.rgb(148, 163, 184);
    }

    private String statusTextForCode(int code, boolean hasToken) {
        if (!hasToken) return "未登录";
        if (code == 0) return "检测中";
        if (code >= 200 && code < 300) return "在线";
        if (code == 401 || code == 403) return "密钥错误";
        return "离线";
    }

    private void updateDeviceCardState() {
        styleDeviceCard(notebookCard, DEVICE_NOTEBOOK.equals(pickerDevice));
        styleDeviceCard(desktopCard, DEVICE_DESKTOP.equals(pickerDevice));
    }

    private void styleDeviceCard(LinearLayout card, boolean selected) {
        if (card == null) return;
        int bg = selected ? Color.rgb(238, 246, 255) : Color.argb(210, 255, 255, 255);
        int stroke = selected ? Color.rgb(69, 132, 255) : Color.argb(95, 203, 213, 225);
        card.setBackground(roundedStroke(bg, stroke, 20, selected ? 1.6f : 1));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            card.setElevation(dp(selected ? 8 : 3));
        }
    }

    private void setDeviceStatus(String device, int code, boolean hasToken) {
        int color = statusColorForCode(code);
        String text = statusTextForCode(code, hasToken);
        TextView dot = DEVICE_DESKTOP.equals(device) ? desktopStatusDot : notebookStatusDot;
        TextView label = DEVICE_DESKTOP.equals(device) ? desktopStatusText : notebookStatusText;
        if (dot != null) dot.setTextColor(color);
        if (label != null) {
            label.setText(text);
            label.setTextColor(color);
        }
        if (device.equals(pickerDevice)) updateStatusViews(text, color);
    }

    private void checkAndRenderDeviceStatus(String device) {
        String saved = getSavedToken(device);
        if (saved.isEmpty()) {
            setDeviceStatus(device, -1, false);
            return;
        }
        setDeviceStatus(device, 0, true);
        new Thread(() -> {
            int code = checkDeviceHttpStatus(device, saved);
            runOnUiThread(() -> setDeviceStatus(device, code, true));
        }).start();
    }

    private TextView makeSmallLabel(String text) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextColor(Color.rgb(100, 116, 139));
        view.setTextSize(12);
        view.setTypeface(null, android.graphics.Typeface.BOLD);
        return view;
    }

    private LinearLayout makeDeviceCard(String device, String name, String host, boolean selected) {
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.HORIZONTAL);
        card.setGravity(Gravity.CENTER_VERTICAL);
        card.setPadding(dp(16), dp(14), dp(14), dp(14));
        styleDeviceCard(card, selected);
        card.setOnClickListener(v -> {
            pickerDevice = device;
            refreshLoginFieldsForDevice(device);
            updateDeviceCardState();
        });

        ImageView icon = new ImageView(this);
        icon.setImageResource(DEVICE_DESKTOP.equals(device) ? R.drawable.ic_login_desktop : R.drawable.ic_login_laptop);
        icon.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
        icon.setPadding(dp(8), dp(8), dp(8), dp(8));
        icon.setBackground(rounded(Color.rgb(232, 241, 255), 14));
        LinearLayout.LayoutParams iconParams = new LinearLayout.LayoutParams(dp(46), dp(46));
        card.addView(icon, iconParams);

        LinearLayout textBox = new LinearLayout(this);
        textBox.setOrientation(LinearLayout.VERTICAL);
        textBox.setPadding(dp(12), 0, dp(8), 0);
        TextView title = new TextView(this);
        title.setText(name);
        title.setTextSize(16);
        title.setTypeface(null, android.graphics.Typeface.BOLD);
        title.setTextColor(Color.rgb(15, 23, 42));
        textBox.addView(title);
        TextView sub = new TextView(this);
        sub.setText(host);
        sub.setTextSize(12);
        sub.setTextColor(Color.rgb(100, 116, 139));
        textBox.addView(sub);
        card.addView(textBox, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));

        LinearLayout statusBox = new LinearLayout(this);
        statusBox.setOrientation(LinearLayout.HORIZONTAL);
        statusBox.setGravity(Gravity.CENTER_VERTICAL);
        TextView dot = new TextView(this);
        dot.setText("●");
        dot.setTextSize(15);
        TextView label = new TextView(this);
        label.setTextSize(12);
        label.setTypeface(null, android.graphics.Typeface.BOLD);
        label.setPadding(dp(5), 0, 0, 0);
        statusBox.addView(dot);
        statusBox.addView(label);
        card.addView(statusBox);

        if (DEVICE_DESKTOP.equals(device)) {
            desktopStatusDot = dot;
            desktopStatusText = label;
        } else {
            notebookStatusDot = dot;
            notebookStatusText = label;
        }
        setDeviceStatus(device, -1, false);
        return card;
    }

    private void refreshLoginFieldsForDevice(String device) {
        pickerDevice = device;
        String saved = getSavedToken(device);
        if (loginTokenInput != null) {
            loginTokenInput.setText(saved);
        }
        if (loginRememberSwitch != null) {
            loginRememberSwitch.setChecked(!saved.isEmpty());
        }
        if (loginActionButton != null) {
            loginActionButton.setText("连接到 " + getDeviceTitle(device));
        }
        if (saved.isEmpty()) {
            updateStatusViews("未登录", Color.rgb(148, 156, 170));
            return;
        }
        updateStatusViews("检测中…", Color.rgb(245, 158, 11));
        new Thread(() -> {
            int code = checkDeviceHttpStatus(device, saved);
            runOnUiThread(() -> {
                if (code >= 200 && code < 300) {
                    updateStatusViews("在线", Color.rgb(16, 185, 129));
                } else if (code == 401 || code == 403) {
                    updateStatusViews("密钥错误", Color.rgb(239, 68, 68));
                } else {
                    updateStatusViews("离线", Color.rgb(239, 68, 68));
                }
            });
        }).start();
    }

    private String baseDeviceButtonText(String title, String subtitle, boolean selected, String status) {
        String prefix = selected ? "✓ " : "";
        return prefix + title + "\n" + subtitle + "\n" + status;
    }

    private Button makeDeviceButton(String title, String subtitle, String device, boolean selected, EditText tokenInput, CheckBox rememberBox) {
        Button button = new Button(this);
        button.setText(baseDeviceButtonText(title, subtitle, selected, getSavedToken(device).isEmpty() ? "状态：未输入密钥" : "状态：检测中…"));
        button.setAllCaps(false);
        button.setTextSize(17);
        button.setTextColor(Color.rgb(10, 20, 35));
        button.setGravity(Gravity.CENTER);
        button.setPadding(24, 22, 24, 22);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            button.setElevation(selected ? 10 : 4);
        }
        button.setOnClickListener(v -> loginDevice(device, tokenInput, rememberBox));
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
        );
        params.setMargins(0, 14, 0, 0);
        button.setLayoutParams(params);
        checkDeviceStatus(button, title, subtitle, device, selected);
        return button;
    }

    private EditText makeTokenInput(String device) {
        EditText input = new EditText(this);
        input.setSingleLine(true);
        input.setText(getSavedToken(device));
        input.setHint("输入该设备连接密钥");
        input.setTextSize(15);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        input.setSelectAllOnFocus(false);
        input.setPadding(20, 12, 20, 12);
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
        );
        params.setMargins(0, 8, 0, 0);
        input.setLayoutParams(params);
        return input;
    }

    private CheckBox makeRememberBox(boolean checked) {
        CheckBox box = new CheckBox(this);
        box.setText("记住密钥");
        box.setTextColor(Color.rgb(85, 94, 110));
        box.setTextSize(14);
        box.setChecked(checked);
        return box;
    }

    private void loginDevice(String device, EditText tokenInput, CompoundButton rememberBox) {
        String token = tokenInput.getText() == null ? "" : tokenInput.getText().toString().trim();
        if (token.isEmpty()) {
            Toast.makeText(this, "请输入该设备的连接密钥", Toast.LENGTH_SHORT).show();
            return;
        }
        Toast.makeText(this, "正在验证设备密钥…", Toast.LENGTH_SHORT).show();
        new Thread(() -> {
            int code = checkDeviceHttpStatus(device, token);
            runOnUiThread(() -> {
                if (code >= 200 && code < 300) {
                    openDevice(device, token, rememberBox.isChecked());
                } else if (code == 401 || code == 403) {
                    Toast.makeText(this, "密钥错误或无权限", Toast.LENGTH_LONG).show();
                } else if (code > 0) {
                    Toast.makeText(this, "设备异常：HTTP " + code, Toast.LENGTH_LONG).show();
                } else {
                    Toast.makeText(this, "设备探测超时，正在打开页面继续验证…", Toast.LENGTH_LONG).show();
                    openDevice(device, token, rememberBox.isChecked());
                }
            });
        }).start();
    }

    private String buildConfigCheckUrl(String deviceUrl, String token) {
        Uri uri = Uri.parse(deviceUrl);
        Uri.Builder builder = new Uri.Builder()
                .scheme(uri.getScheme())
                .encodedAuthority(uri.getEncodedAuthority())
                .path("/codex/config");
        if (token != null && !token.isEmpty()) {
            builder.appendQueryParameter("token", token);
        }
        builder.appendQueryParameter("t", String.valueOf(System.currentTimeMillis()));
        return builder.build().toString();
    }

    private int checkDeviceHttpStatus(String device, String token) {
        HttpURLConnection connection = null;
        try {
            URL url = new URL(buildConfigCheckUrl(getDeviceUrl(device), token));
            connection = (HttpURLConnection) url.openConnection();
            connection.setRequestMethod("GET");
            connection.setConnectTimeout(12000);
            connection.setReadTimeout(12000);
            connection.setUseCaches(false);
            return connection.getResponseCode();
        } catch (Exception ignored) {
            return -1;
        } finally {
            if (connection != null) {
                connection.disconnect();
            }
        }
    }

    private void checkDeviceStatus(Button button, String title, String subtitle, String device, boolean selected) {
        String savedToken = getSavedToken(device);
        if (savedToken.isEmpty()) {
            button.setText(baseDeviceButtonText(title, subtitle, selected, "状态：未登录"));
            return;
        }
        new Thread(() -> {
            String status = "状态：离线或不可访问";
            int code = checkDeviceHttpStatus(device, savedToken);
            if (code >= 200 && code < 300) {
                status = "状态：在线，可连接";
            } else if (code == 401 || code == 403) {
                status = "状态：在线，但密钥未通过";
            } else if (code > 0) {
                status = "状态：异常 HTTP " + code;
            }
            final String finalStatus = status;
            runOnUiThread(() -> button.setText(baseDeviceButtonText(title, subtitle, selected, finalStatus)));
        }).start();
    }

    private void showDevicePicker() {
        if (webView != null) {
            webView.stopLoading();
        }
        String selected = getPreferences().getString(PREF_DEVICE, DEVICE_NOTEBOOK);
        pickerDevice = selected;

        ScrollView scrollView = new ScrollView(this);
        scrollView.setFillViewport(true);
        scrollView.setBackground(gradient(Color.rgb(231, 241, 255), Color.rgb(255, 255, 255), 0));

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setGravity(Gravity.CENTER_HORIZONTAL);
        root.setPadding(dp(24), dp(46), dp(24), dp(30));
        scrollView.addView(root, new ScrollView.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
        ));

        ImageView icon = new ImageView(this);
        icon.setImageResource(R.drawable.ic_login_logo);
        icon.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
        icon.setPadding(dp(14), dp(14), dp(14), dp(14));
        icon.setBackground(roundedStroke(Color.argb(185, 255, 255, 255), Color.argb(130, 120, 160, 255), 24, 1));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) icon.setElevation(dp(5));
        LinearLayout.LayoutParams iconParams = new LinearLayout.LayoutParams(dp(78), dp(78));
        root.addView(icon, iconParams);

        TextView title = makeText("Codex Assistant", 30, Color.rgb(10, 18, 34), android.graphics.Typeface.BOLD);
        LinearLayout.LayoutParams titleParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
        );
        titleParams.setMargins(0, dp(18), 0, 0);
        root.addView(title, titleParams);

        TextView desc = makeText("请选择设备进行连接", 15, Color.rgb(100, 112, 132), android.graphics.Typeface.NORMAL);
        desc.setLineSpacing(4, 1.0f);
        LinearLayout.LayoutParams descParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
        );
        descParams.setMargins(0, dp(8), 0, dp(22));
        root.addView(desc, descParams);

        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(20), dp(20), dp(20), dp(20));
        card.setBackground(roundedStroke(Color.argb(218, 255, 255, 255), Color.argb(105, 181, 199, 255), 24, 1));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            card.setElevation(dp(9));
        }
        LinearLayout.LayoutParams cardParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
        );
        cardParams.setMargins(0, 0, 0, 0);
        root.addView(card, cardParams);

        LinearLayout statusRow = new LinearLayout(this);
        statusRow.setOrientation(LinearLayout.HORIZONTAL);
        statusRow.setGravity(Gravity.CENTER_VERTICAL);
        statusRow.setPadding(0, 0, 0, dp(14));
        TextView statusLabel = new TextView(this);
        statusLabel.setText("设备登录选择系统");
        statusLabel.setTextColor(Color.rgb(17, 24, 39));
        statusLabel.setTextSize(16);
        statusLabel.setTypeface(null, android.graphics.Typeface.BOLD);
        statusRow.addView(statusLabel, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        statusDotView = new TextView(this);
        statusDotView.setText("●");
        statusDotView.setTextSize(20);
        statusRow.addView(statusDotView);
        statusTextView = new TextView(this);
        statusTextView.setTextSize(14);
        statusTextView.setTypeface(null, android.graphics.Typeface.BOLD);
        statusTextView.setPadding(dp(6), 0, 0, 0);
        statusRow.addView(statusTextView);
        card.addView(statusRow);

        card.addView(makeSmallLabel("设备连接密钥"));
        loginTokenInput = makeTokenInput(selected);
        loginTokenInput.setHint("输入设备连接密钥");
        loginTokenInput.setCompoundDrawablesWithIntrinsicBounds(R.drawable.ic_login_lock, 0, 0, 0);
        loginTokenInput.setCompoundDrawablePadding(dp(10));
        loginTokenInput.setBackground(roundedStroke(Color.argb(235, 248, 251, 255), Color.rgb(198, 211, 235), 18, 1));
        LinearLayout.LayoutParams tokenParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                dp(58)
        );
        tokenParams.setMargins(0, dp(8), 0, dp(16));
        card.addView(loginTokenInput, tokenParams);

        LinearLayout rememberRow = new LinearLayout(this);
        rememberRow.setOrientation(LinearLayout.HORIZONTAL);
        rememberRow.setGravity(Gravity.CENTER_VERTICAL);
        ImageView rememberIcon = new ImageView(this);
        rememberIcon.setImageResource(R.drawable.ic_login_shield);
        rememberIcon.setPadding(dp(6), dp(6), dp(6), dp(6));
        rememberIcon.setBackground(rounded(Color.rgb(237, 243, 255), 10));
        LinearLayout.LayoutParams rememberIconParams = new LinearLayout.LayoutParams(dp(34), dp(34));
        rememberIconParams.setMargins(0, 0, dp(10), 0);
        rememberRow.addView(rememberIcon, rememberIconParams);
        TextView rememberLabel = new TextView(this);
        rememberLabel.setText("记住该设备");
        rememberLabel.setTextSize(15);
        rememberLabel.setTextColor(Color.rgb(43, 54, 75));
        rememberLabel.setTypeface(null, android.graphics.Typeface.BOLD);
        rememberRow.addView(rememberLabel, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        loginRememberSwitch = new Switch(this);
        loginRememberSwitch.setChecked(!getSavedToken(selected).isEmpty());
        rememberRow.addView(loginRememberSwitch);
        card.addView(rememberRow);

        TextView section = makeSmallLabel("可连接设备");
        LinearLayout.LayoutParams sectionParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
        );
        sectionParams.setMargins(0, dp(20), 0, dp(8));
        card.addView(section, sectionParams);

        notebookCard = makeDeviceCard(DEVICE_NOTEBOOK, "笔记本 Codex", "主连接地址", DEVICE_NOTEBOOK.equals(selected));
        LinearLayout.LayoutParams notebookParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
        );
        notebookParams.setMargins(0, 0, 0, dp(10));
        card.addView(notebookCard, notebookParams);

        desktopCard = makeDeviceCard(DEVICE_DESKTOP, "台式机 Codex", "备用连接地址", DEVICE_DESKTOP.equals(selected));
        card.addView(desktopCard, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
        ));

        Button loginButton = new Button(this);
        loginActionButton = loginButton;
        loginButton.setText("连接到 " + getDeviceTitle(selected));
        loginButton.setAllCaps(false);
        loginButton.setTextSize(17);
        loginButton.setTypeface(null, android.graphics.Typeface.BOLD);
        loginButton.setTextColor(Color.WHITE);
        loginButton.setBackground(gradient(Color.rgb(44, 102, 255), Color.rgb(12, 190, 170), 18));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            loginButton.setElevation(dp(4));
        }
        LinearLayout.LayoutParams loginParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                dp(58)
        );
        loginParams.setMargins(0, dp(18), 0, 0);
        card.addView(loginButton, loginParams);

        loginButton.setOnClickListener(v -> loginDevice(pickerDevice, loginTokenInput, loginRememberSwitch));
        refreshLoginFieldsForDevice(selected);
        checkAndRenderDeviceStatus(DEVICE_NOTEBOOK);
        checkAndRenderDeviceStatus(DEVICE_DESKTOP);

        TextView hint = makeText("提示：进入聊天后，在根页面按返回键可回到这里切换设备。", 13, Color.rgb(111, 119, 138), android.graphics.Typeface.NORMAL);
        LinearLayout.LayoutParams hintParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
        );
        hintParams.setMargins(0, dp(18), 0, 0);
        root.addView(hint, hintParams);

        setContentView(scrollView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));
    }

    private void requestHelpfulPermissions() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            return;
        }
        String[] permissions;
        if (Build.VERSION.SDK_INT >= 33) {
            permissions = new String[] {
                    Manifest.permission.CAMERA,
                    Manifest.permission.READ_MEDIA_IMAGES,
                    Manifest.permission.READ_MEDIA_VIDEO
            };
        } else {
            permissions = new String[] {
                    Manifest.permission.CAMERA,
                    Manifest.permission.READ_EXTERNAL_STORAGE
            };
        }
        requestPermissions(permissions, PERMISSION_REQUEST);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != FILE_CHOOSER_REQUEST || filePathCallback == null) {
            return;
        }
        Uri[] results = null;
        if (resultCode == RESULT_OK && data != null) {
            if (data.getClipData() != null) {
                int count = data.getClipData().getItemCount();
                results = new Uri[count];
                for (int i = 0; i < count; i++) {
                    results[i] = data.getClipData().getItemAt(i).getUri();
                }
            } else if (data.getData() != null) {
                results = new Uri[] { data.getData() };
            }
        }
        filePathCallback.onReceiveValue(results);
        filePathCallback = null;
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
            return;
        }
        if (webView != null && currentDevice != null && !currentDevice.isEmpty()) {
            currentDevice = "";
            showDevicePicker();
            return;
        }
        super.onBackPressed();
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (webView != null) {
            webView.saveState(outState);
        }
    }

    @Override
    protected void onDestroy() {
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
