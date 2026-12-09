#pragma once
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// Status bits returned by state-mutating calls.
enum {
  BF_WANT_READ = 1 << 0,
  BF_WANT_WRITE = 1 << 1,
  BF_HANDSHAKE_DONE = 1 << 2,
  BF_EOF = 1 << 3,
  BF_ERROR = 1 << 4,
  BF_CLOSED = 1 << 5,
};

// Install the CA bundle (PEM, concatenated) used for peer verification.
// Parsed once into a shared X509_STORE. Returns 1 on success, 0 on error.
// Must be called before bf_create() when verification is enabled.
int bf_set_ca_bundle(const char *pem, int len);

// Create a client session for `host` (used for SNI and hostname verification).
// `alpn_csv` is a comma-separated ALPN protocol list, e.g. "h2,http/1.1".
// Returns a handle >= 0, or -1 on failure (see bf_error(-1) is not valid;
// the failure reason is lost, so callers should treat -1 as fatal setup error).
int bf_create(const char *host, const char *alpn_csv, int verify);

// Destroy a session and free its handle slot.
void bf_destroy(int handle);

// Current status bitmask for a session.
int bf_status(int handle);

// Feed ciphertext received from the transport into the session.
// Drives the handshake while it is incomplete. Returns_new status.
int bf_feed(int handle, const unsigned char *data, int len);

// Drives the handshake while it is incomplete. Returns new status.
int bf_write_plain(int handle, const unsigned char *data, int len);

// Decrypt available plaintext into `out` (capacity `cap`).
// Returns bytes copied (>0), 0 if more ciphertext is needed, -1 on EOF/error
// (inspect bf_status()/bf_error()).
int bf_read_plain(int handle, unsigned char *out, int cap);

// Bytes of ciphertext waiting to be sent to the transport.
int bf_pending_cipher(int handle);

// Copy up to `cap` pending ciphertext bytes into `out`, consuming them.
// Returns bytes copied, or -1 on error.
int bf_take_cipher(int handle, unsigned char *out, int cap);

// Begin close_notify. Returns new status; drain pending cipher afterwards.
int bf_shutdown(int handle);

// Last error string for a session (owned by the session; valid until the
// next mutating call or destroy). Empty string if none.
const char *bf_error(int handle);

// Negotiated ALPN protocol, TLS version string, and numeric verify result
// (X509_V_OK == 0). String getters return bytes copied (excluding NUL), -1
// if unavailable.
int bf_alpn(int handle, char *out, int cap);
int bf_tls_version(int handle, char *out, int cap);
long bf_verify_result(int handle);

// Static build info, e.g. "boringssl+b72cb4e".
const char *bf_version(void);

#ifdef __cplusplus
} // extern "C"
#endif
