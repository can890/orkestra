import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Testler gerçek ev klasörüne yazmasın: Colab hesap sarmalayıcıları, durum ve iş dosyaları
// HOME altından çözülür. Bir testin sahte CLI yolu gerçek "ikinci hesap" sarmalayıcısının
// üzerine yazmıştı (Mac'te test çalışınca). Her test dosyası ilk iş bu modülü içe aktarır.
process.env.HOME = mkdtempSync(join(tmpdir(), 'sovra-colab-test-home-'));
delete process.env.SOVRA_COLAB_STATE_FILE;
delete process.env.SOVRA_COLAB_WORK_STATE_FILE;
process.env.SOVRA_COLAB_TELEGRAM = '0';
