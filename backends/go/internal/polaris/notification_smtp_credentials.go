package polaris

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"os"
	"strings"
)

func smtpAllowed(host, port string) bool {
	standard := contains([]string{"465", "587", "2465", "2525", "2587"}, port)
	if host == "" || !validSMTPPort(port) {
		return false
	}
	allowed := strings.TrimSpace(os.Getenv("SMTP_ALLOWED_HOSTS"))
	if allowed == "" {
		return standard
	}
	for _, h := range strings.Split(allowed, ",") {
		if strings.EqualFold(host+":"+port, strings.TrimSpace(h)) || (standard && strings.EqualFold(host, strings.TrimSpace(h))) {
			return true
		}
	}
	return false
}

func smtpCipher(material []byte) (cipher.AEAD, error) {
	if len(material) != 32 {
		return nil, errors.New("smtp_key_unavailable")
	}
	key, err := hkdf.Key(sha256.New, material, []byte("uptime-polaris-smtp-credentials-v1"), "smtp-password", 32)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

// Bind each password to its channel, destination and login.
// 将密码绑定到渠道、目标主机与登录名。
func smtpContext(id string, c Object) []byte {
	return []byte(strings.Join([]string{"smtp-v1", id, smtpEndpoint(c), str(c, "username")}, "\x00"))
}

func sealSMTP(id string, c Object, material []byte) error {
	aead, err := smtpCipher(material)
	if err != nil {
		return err
	}
	nonce := make([]byte, aead.NonceSize())
	if _, err = rand.Read(nonce); err != nil {
		return err
	}
	data := aead.Seal(nil, nonce, []byte(str(c, "password")), smtpContext(id, c))
	enc := base64.StdEncoding.EncodeToString
	c["password_ciphertext"] = "v1." + enc(nonce) + "." + enc(data)
	delete(c, "password")
	return nil
}

func openSMTP(id string, c Object, material []byte) (string, error) {
	invalid := errors.New("smtp_credential_unavailable")
	value := str(c, "password_ciphertext")
	if len(value) > 1420 {
		return "", invalid
	}
	parts := strings.Split(value, ".")
	if len(parts) != 3 || parts[0] != "v1" {
		return "", invalid
	}
	aead, err := smtpCipher(material)
	if err != nil {
		return "", invalid
	}
	nonce, err := base64.StdEncoding.DecodeString(parts[1])
	if err != nil || len(nonce) != aead.NonceSize() {
		return "", invalid
	}
	data, err := base64.StdEncoding.DecodeString(parts[2])
	if err != nil {
		return "", invalid
	}
	plain, err := aead.Open(nil, nonce, data, smtpContext(id, c))
	if err != nil {
		return "", invalid
	}
	return string(plain), nil
}
