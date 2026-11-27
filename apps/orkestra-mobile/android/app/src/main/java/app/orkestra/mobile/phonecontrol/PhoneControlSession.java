package app.orkestra.mobile.phonecontrol;

import org.json.JSONException;
import org.json.JSONObject;

/**
 * Tek bir `notifications` oturumu üzerindeki telefon kontrolü wire mantığı (phone-control.md §3):
 * açıkken `phoneControl.commands` aboneliği + `phoneControl.hello`; komut olaylarını yürütücüye
 * verir, sonucu `phoneControl.respond` ile gönderir. Eski masaüstü bu alanı tanımazsa yalnızca
 * "desteklenmiyor" durumuna geçer; bildirim oturumunu ASLA düşürmez (istisna fırlatmaz).
 *
 * Taşımadan bağımsızdır ({@link Wire}); `HostLink` bağlar, JVM testleri sahte wire ile sürer.
 * {@link #sync()} ve {@link #handle} farklı iş parçacıklarından çağrılabilir (eşzamanlı güvenli).
 */
public final class PhoneControlSession {
    public static final String TOPIC = "phoneControl.commands";
    public static final String HELLO_PATH = "phoneControl.hello";
    public static final String RESPOND_PATH = "phoneControl.respond";

    /** Kontrol kapalı (abonelik yok). */
    public static final String STATE_OFF = "off";
    /** Abone olundu, `hello` yanıtı bekleniyor. */
    public static final String STATE_PENDING = "pending";
    /** Masaüstü `hello`'yu kabul etti: komut alınabilir. */
    public static final String STATE_ACTIVE = "active";
    /** Bu masaüstü `phoneControl` alanını tanımıyor (eski sürüm). */
    public static final String STATE_UNSUPPORTED = "unsupported";

    /** Şifreli oturuma wire iletisi gönderen taraf (eşzamanlı güvenli olmalı). */
    public interface Wire {
        void send(JSONObject message) throws Exception;

        String nextId();
    }

    /** Servis tarafı: tercih, `hello` girdisi ve komut yürütme (tüm bağlantılarda ortak). */
    public interface Handler {
        /** Kullanıcı telefon kontrolünü açtı mı (anlık okunur)? */
        boolean enabled();

        /** `phoneControl.hello` girdisi. */
        JSONObject hello(boolean enabled);

        /** Komutu arka planda yürütür; sonucu bir kez {@code responder}'a verir. */
        void execute(JSONObject event, Responder responder);
    }

    public interface Host extends Handler {
        void onState(String state);
    }

    public interface Responder {
        void respond(JSONObject result);
    }

    private final Wire wire;
    private final Host host;
    private boolean attached = false;
    private String attachId;
    private String helloId;
    private boolean helloEnabled;
    private boolean unsupported = false;
    private String state = STATE_OFF;
    private volatile boolean closed = false;

    public PhoneControlSession(Wire wire, Host host) {
        this.wire = wire;
        this.host = host;
    }

    public synchronized String state() {
        return state;
    }

    /** `phoneControl.commands` aboneliği gönderildi ve bırakılmadı mı? */
    public synchronized boolean isAttached() {
        return attached && !closed;
    }

    /**
     * Tercihe göre aboneliği kurar/bırakır ve güncel durumu `hello` ile bildirir. Oturum açılınca ve
     * tercih ya da erişilebilirlik durumu değişince çağrılır.
     */
    public synchronized void sync() throws Exception {
        if (closed || unsupported) return;
        boolean enabled = host.enabled();
        if (enabled && !attached) {
            attachId = wire.nextId();
            attached = true;
            wire.send(new JSONObject().put("kind", "attach").put("id", attachId).put("topic", TOPIC));
        } else if (!enabled && attached) {
            attached = false;
            attachId = null;
            wire.send(new JSONObject().put("kind", "detach").put("topic", TOPIC));
        }
        helloId = wire.nextId();
        helloEnabled = enabled;
        wire.send(new JSONObject()
                .put("kind", "call")
                .put("id", helloId)
                .put("path", HELLO_PATH)
                .put("input", host.hello(enabled)));
        setState(enabled ? STATE_PENDING : STATE_OFF);
    }

    /** Wire iletisi bu alana aitse işler ve {@code true} döner; değilse dokunmaz. */
    public synchronized boolean handle(JSONObject message) {
        String kind = message.optString("kind");
        switch (kind) {
            case "result": {
                String id = message.optString("id");
                boolean ok = message.optBoolean("ok", false);
                if (id.equals(attachId)) {
                    attachId = null;
                    if (!ok) markUnsupported();
                    return true;
                }
                if (id.equals(helloId)) {
                    helloId = null;
                    if (!ok) {
                        markUnsupported();
                    } else if (helloEnabled && attached) {
                        JSONObject value = message.optJSONObject("value");
                        boolean accepted = value == null || value.optBoolean("accepted", true);
                        setState(accepted ? STATE_ACTIVE : STATE_PENDING);
                    }
                    return true;
                }
                return false;
            }
            case "update": {
                if (!TOPIC.equals(message.optString("topic"))) return false;
                if (!attached || closed) return true;
                JSONObject update = message.optJSONObject("update");
                JSONObject delta = update == null ? null : update.optJSONObject("delta");
                JSONObject event = delta == null ? null : delta.optJSONObject("event");
                if (event == null || !"command".equals(event.optString("type"))) return true;
                String id = PhoneCommand.commandId(event);
                if (id == null) return true;
                host.execute(event, result -> respond(result));
                return true;
            }
            case "topic-gap":
                // Kaçan komutları masaüstü zaman aşımıyla bitirir; yeniden eşitleme gerekmez.
                return TOPIC.equals(message.optString("topic"));
            case "topic-error":
                if (!TOPIC.equals(message.optString("topic"))) return false;
                if (!message.optBoolean("retrying", false)) {
                    // Sunucu aboneliği bıraktı: bir sonraki eşitlemede yeniden abone olunur.
                    attached = false;
                    attachId = null;
                    setState(STATE_OFF);
                }
                return true;
            default:
                return false;
        }
    }

    /** Oturum kapandı: geç kalan yanıtlar gönderilmez. */
    public void close() {
        closed = true;
    }

    private void respond(JSONObject result) {
        if (closed || result == null) return;
        try {
            wire.send(new JSONObject()
                    .put("kind", "call")
                    .put("id", wire.nextId())
                    .put("path", RESPOND_PATH)
                    .put("input", result));
        } catch (JSONException error) {
            // Oluşturulamayan yanıt: masaüstü zaman aşımıyla bitirir.
        } catch (Exception error) {
            // Bağlantı koptu: oturum zaten kapanıyor.
        }
    }

    private void markUnsupported() {
        unsupported = true;
        attached = false;
        attachId = null;
        helloId = null;
        setState(STATE_UNSUPPORTED);
    }

    private void setState(String next) {
        if (next.equals(state)) return;
        state = next;
        host.onState(next);
    }
}
