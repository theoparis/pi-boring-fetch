#include "ssl_core.h"

#include <openssl/bio.h>
#include <openssl/err.h>
#include <openssl/pem.h>
#include <openssl/ssl.h>
#include <openssl/x509.h>

#include <cstring>
#include <mutex>
#include <string>
#include <vector>

namespace {

struct Session {
  bssl::UniquePtr<SSL_CTX> ctx;
  bssl::UniquePtr<SSL> ssl;
  BIO *rbio = nullptr; // owned by SSL after SSL_set_bio
  BIO *wbio = nullptr; // owned by SSL after SSL_set_bio
  bool handshake_done = false;
  bool error = false;
  bool eof = false;
  bool closed = false;
  bool verify_enabled = false;
  std::string last_error;
};

std::vector<Session *> g_sessions{nullptr}; // slot 0 unused; nullptr = free
std::mutex g_mu;
X509_STORE *g_store = nullptr; // owned, lives for process lifetime

Session *Get(int handle) {
  if (handle <= 0 || static_cast<size_t>(handle) >= g_sessions.size()) {
    return nullptr;
  }
  return g_sessions[handle];
}

int StatusOf(Session *s) {
  int st = 0;
  if (s->handshake_done)
    st |= BF_HANDSHAKE_DONE;
  if (s->eof)
    st |= BF_EOF;
  if (s->error)
    st |= BF_ERROR;
  if (s->closed)
    st |= BF_CLOSED;
  if (!s->error && !s->eof) {
    // Before the handshake, SSL_connect tells us which direction it needs.
    // After it, pending ciphertext means "write", otherwise "read".
    if (BIO_pending(s->wbio) > 0) {
      st |= BF_WANT_WRITE;
    } else {
      st |= BF_WANT_READ;
    }
    if (!s->handshake_done && BIO_pending(s->wbio) == 0 &&
        BIO_pending(s->rbio) == 0) {
      st |= BF_WANT_READ;
    }
  }
  return st;
}

void CaptureError(Session *s) {
  s->error = true;
  s->last_error.clear();
  uint32_t err;
  while ((err = ERR_get_error()) != 0) {
    char buf[256];
    ERR_error_string_n(err, buf, sizeof(buf));
    if (!s->last_error.empty())
      s->last_error += "; ";
    s->last_error += buf;
  }
  if (s->last_error.empty())
    s->last_error = "TLS error";
  ERR_clear_error();
}

// Drive SSL_connect until it needs more input, completes, or fails.
// Returns 1 if handshake completed, 0 if it needs more input, -1 on error.
int DriveHandshake(Session *s) {
  for (;;) {
    ERR_clear_error();
    int r = SSL_connect(s->ssl.get());
    if (r == 1) {
      s->handshake_done = true;
      long vr = SSL_get_verify_result(s->ssl.get());
      if (s->verify_enabled && vr != X509_V_OK) {
        // With SSL_VERIFY_PEER the handshake normally aborts first; keep
        // this as a hard fail-safe.
        s->last_error = "certificate verification failed (result " +
                        std::to_string(vr) + ")";
        s->error = true;
        return -1;
      }
      return 1;
    }
    int ssl_err = SSL_get_error(s->ssl.get(), r);
    if (ssl_err == SSL_ERROR_WANT_READ)
      return 0;
    if (ssl_err == SSL_ERROR_WANT_WRITE)
      continue; // drain via pending cipher
    CaptureError(s);
    if (s->last_error == "TLS error") {
      s->last_error = "TLS handshake failed";
    }
    return -1;
  }
}

bssl::UniquePtr<SSL_CTX> MakeCtx(const char *alpn_csv, int verify) {
  bssl::UniquePtr<SSL_CTX> ctx(SSL_CTX_new(TLS_client_method()));
  if (!ctx)
    return nullptr;

  SSL_CTX_set_min_proto_version(ctx.get(), TLS1_2_VERSION);
  SSL_CTX_set_max_proto_version(ctx.get(), TLS1_3_VERSION);
  SSL_CTX_set_verify(ctx.get(), verify ? SSL_VERIFY_PEER : SSL_VERIFY_NONE,
                     nullptr);
  if (verify) {
    std::lock_guard<std::mutex> lock(g_mu);
    if (g_store != nullptr) {
      SSL_CTX_set1_verify_cert_store(ctx.get(), g_store);
    } else {
      // No bundle installed (should not happen via the JS loader, which
      // always calls bf_set_ca_bundle first): fall back to OS defaults.
      SSL_CTX_set_default_verify_paths(ctx.get());
    }
  }

  // Desktop-Chrome shaped ClientHello (BoringSSL is Chrome's TLS library;
  // these knobs reproduce the fingerprint characteristics Chrome sends).
  SSL_CTX_set_grease_enabled(ctx.get(), 1);
  SSL_CTX_set_permute_extensions(ctx.get(), 1);
  static const uint16_t kGroups[] = {
      SSL_GROUP_X25519,
      SSL_GROUP_X25519_MLKEM768,
      SSL_GROUP_SECP256R1,
      SSL_GROUP_SECP384R1,
  };
  SSL_CTX_set1_group_ids(ctx.get(), kGroups,
                         sizeof(kGroups) / sizeof(kGroups[0]));
  SSL_CTX_set_cipher_list(
      ctx.get(), "ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:"
                 "ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:"
                 "ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305:"
                 "ECDHE-RSA-AES128-SHA256:ECDHE-RSA-AES256-SHA384");
  // Pin TLS 1.3 suite order to Chrome's (AES256, AES128, ChaCha20).
  static const uint16_t kTls13Ciphers[] = {SSL_CIPHER_AES_256_GCM_SHA384,
                                           SSL_CIPHER_AES_128_GCM_SHA256,
                                           SSL_CIPHER_CHACHA20_POLY1305_SHA256};
  SSL_CTX_set1_tls13_ciphers(ctx.get(), kTls13Ciphers, nullptr,
                             sizeof(kTls13Ciphers) / sizeof(kTls13Ciphers[0]));
  SSL_CTX_enable_ocsp_stapling(ctx.get());
  SSL_CTX_enable_signed_cert_timestamps(ctx.get());

  if (alpn_csv != nullptr && alpn_csv[0] != '\0') {
    std::string packed;
    const char *p = alpn_csv;
    while (*p) {
      const char *comma = p;
      while (*comma && *comma != ',')
        comma++;
      size_t len = static_cast<size_t>(comma - p);
      if (len > 0 && len <= 255) {
        packed.push_back(static_cast<char>(len));
        packed.append(p, len);
      }
      p = *comma ? comma + 1 : comma;
    }
    if (!packed.empty()) {
      SSL_CTX_set_alpn_protos(ctx.get(),
                              reinterpret_cast<const uint8_t *>(packed.data()),
                              packed.size());
    }
  }
  return ctx;
}

int CopyStr(const char *src, char *out, int cap) {
  if (src == nullptr || out == nullptr || cap <= 0)
    return -1;
  size_t len = strlen(src);
  size_t n =
      len < static_cast<size_t>(cap - 1) ? len : static_cast<size_t>(cap - 1);
  memcpy(out, src, n);
  out[n] = '\0';
  return static_cast<int>(n);
}

} // namespace

int bf_set_ca_bundle(const char *pem, int len) {
  if (pem == nullptr || len <= 0)
    return 0;
  bssl::UniquePtr<BIO> bio(BIO_new_mem_buf(pem, len));
  if (!bio)
    return 0;
  bssl::UniquePtr<X509_STORE> store(X509_STORE_new());
  if (!store)
    return 0;
  int added = 0;
  for (;;) {
    X509 *cert = PEM_read_bio_X509(bio.get(), nullptr, nullptr, nullptr);
    if (cert == nullptr)
      break;
    if (X509_STORE_add_cert(store.get(), cert) == 1)
      added++;
    X509_free(cert);
  }
  ERR_clear_error(); // PEM_read_bio_X509 sets an error at EOF; expected.
  if (added == 0)
    return 0;
  std::lock_guard<std::mutex> lock(g_mu);
  if (g_store != nullptr)
    X509_STORE_free(g_store);
  g_store = store.release();
  return 1;
}

int bf_create(const char *host, const char *alpn_csv, int verify) {
  if (host == nullptr || host[0] == '\0')
    return -1;
  auto *s = new Session();
  s->verify_enabled = verify != 0;
  s->ctx = MakeCtx(alpn_csv, verify);
  if (!s->ctx) {
    delete s;
    return -1;
  }
  s->ssl.reset(SSL_new(s->ctx.get()));
  if (!s->ssl) {
    delete s;
    return -1;
  }
  s->rbio = BIO_new(BIO_s_mem());
  s->wbio = BIO_new(BIO_s_mem());
  if (s->rbio == nullptr || s->wbio == nullptr) {
    delete s;
    return -1;
  }
  SSL_set_bio(s->ssl.get(), s->rbio, s->wbio);
  SSL_set_tlsext_host_name(s->ssl.get(), host);
  SSL_set1_host(s->ssl.get(), host);
  // Emit the ClientHello into wbio via an initial connect attempt.
  DriveHandshake(s);

  std::lock_guard<std::mutex> lock(g_mu);
  for (size_t i = 1; i < g_sessions.size(); i++) {
    if (g_sessions[i] == nullptr) {
      g_sessions[i] = s;
      return static_cast<int>(i);
    }
  }
  g_sessions.push_back(s);
  return static_cast<int>(g_sessions.size() - 1);
}

void bf_destroy(int handle) {
  std::lock_guard<std::mutex> lock(g_mu);
  Session *s = Get(handle);
  if (s == nullptr)
    return;
  g_sessions[handle] = nullptr;
  delete s;
}

int bf_status(int handle) {
  Session *s = Get(handle);
  return s ? StatusOf(s) : BF_ERROR;
}

int bf_feed(int handle, const unsigned char *data, int len) {
  Session *s = Get(handle);
  if (s == nullptr)
    return BF_ERROR;
  if (s->error)
    return BF_ERROR;
  if (data != nullptr && len > 0) {
    if (BIO_write(s->rbio, data, len) != len) {
      CaptureError(s);
      return StatusOf(s);
    }
  }
  if (!s->handshake_done) {
    DriveHandshake(s);
  }
  return StatusOf(s);
}

int bf_write_plain(int handle, const unsigned char *data, int len) {
  Session *s = Get(handle);
  if (s == nullptr)
    return BF_ERROR;
  if (s->error)
    return BF_ERROR;
  if (!s->handshake_done) {
    s->last_error = "write before handshake complete";
    s->error = true;
    return StatusOf(s);
  }
  int written = 0;
  while (written < len) {
    ERR_clear_error();
    int n = SSL_write(s->ssl.get(), data + written, len - written);
    if (n > 0) {
      written += n;
      continue;
    }
    int ssl_err = SSL_get_error(s->ssl.get(), n);
    if (ssl_err == SSL_ERROR_WANT_READ || ssl_err == SSL_ERROR_WANT_WRITE) {
      break;
    }
    CaptureError(s);
    break;
  }
  return StatusOf(s);
}

int bf_read_plain(int handle, unsigned char *out, int cap) {
  Session *s = Get(handle);
  if (s == nullptr || out == nullptr || cap <= 0)
    return -1;
  if (s->error)
    return -1;
  if (!s->handshake_done)
    return 0;
  ERR_clear_error();
  int n = SSL_read(s->ssl.get(), out, cap);
  if (n > 0)
    return n;
  int ssl_err = SSL_get_error(s->ssl.get(), n);
  if (ssl_err == SSL_ERROR_WANT_READ || ssl_err == SSL_ERROR_WANT_WRITE) {
    return 0;
  }
  if (ssl_err == SSL_ERROR_ZERO_RETURN) {
    s->eof = true;
    s->closed = true;
    return -1;
  }
  CaptureError(s);
  return -1;
}

int bf_pending_cipher(int handle) {
  Session *s = Get(handle);
  return s ? static_cast<int>(BIO_pending(s->wbio)) : -1;
}

int bf_take_cipher(int handle, unsigned char *out, int cap) {
  Session *s = Get(handle);
  if (s == nullptr || out == nullptr || cap <= 0)
    return -1;
  int n = BIO_read(s->wbio, out, cap);
  return n < 0 ? 0 : n;
}

int bf_shutdown(int handle) {
  Session *s = Get(handle);
  if (s == nullptr)
    return BF_ERROR;
  if (!s->handshake_done || s->error || s->closed)
    return StatusOf(s);
  ERR_clear_error();
  int r = SSL_shutdown(s->ssl.get());
  if (r == 1) {
    s->closed = true;
  } else if (r == 0) {
    // close_notify queued (or awaiting peer's); drain cipher then done.
  } else {
    int ssl_err = SSL_get_error(s->ssl.get(), r);
    if (ssl_err != SSL_ERROR_WANT_READ && ssl_err != SSL_ERROR_WANT_WRITE) {
      CaptureError(s);
    }
  }
  return StatusOf(s);
}

const char *bf_error(int handle) {
  Session *s = Get(handle);
  return s ? s->last_error.c_str() : "";
}

int bf_alpn(int handle, char *out, int cap) {
  Session *s = Get(handle);
  if (s == nullptr || !s->handshake_done)
    return -1;
  const unsigned char *data = nullptr;
  unsigned int len = 0;
  SSL_get0_alpn_selected(s->ssl.get(), &data, &len);
  if (data == nullptr || len == 0)
    return -1;
  if (out == nullptr || cap <= 0)
    return static_cast<int>(len);
  size_t n =
      len < static_cast<size_t>(cap - 1) ? len : static_cast<size_t>(cap - 1);
  memcpy(out, data, n);
  out[n] = '\0';
  return static_cast<int>(n);
}

int bf_tls_version(int handle, char *out, int cap) {
  Session *s = Get(handle);
  if (s == nullptr || !s->handshake_done)
    return -1;
  return CopyStr(SSL_get_version(s->ssl.get()), out, cap);
}

long bf_verify_result(int handle) {
  Session *s = Get(handle);
  return s ? SSL_get_verify_result(s->ssl.get()) : -1;
}

const char *bf_version(void) { return "boringssl"; }
