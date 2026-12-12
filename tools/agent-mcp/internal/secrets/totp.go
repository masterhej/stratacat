// Package secrets implements the local operator-configured secret broker (#12, #50).
package secrets

import (
	"crypto/hmac"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base32"
	"encoding/binary"
	"errors"
	"fmt"
	"hash"
	"math"
	"strings"
	"time"
)

// TOTPParams configures RFC 6238 Time-Based One-Time Password generation.
type TOTPParams struct {
	Period    int    // seconds per time step (default 30)
	Digits    int    // 6..8 (default 6)
	Algorithm string // SHA1 (default), SHA256, or SHA512
}

// GenerateTOTP computes an RFC 6238 TOTP code from a Base32-encoded secret at now.
func GenerateTOTP(base32Secret string, now time.Time, params TOTPParams) (string, error) {
	cleaned := strings.ToUpper(strings.TrimSpace(base32Secret))
	cleaned = strings.ReplaceAll(cleaned, " ", "")
	cleaned = strings.ReplaceAll(cleaned, "-", "")
	if cleaned == "" {
		return "", errors.New("empty TOTP secret")
	}
	// Accept unpadded Base32 secrets cleanly.
	if rem := len(cleaned) % 8; rem != 0 {
		cleaned += strings.Repeat("=", 8-rem)
	}
	key, err := base32.StdEncoding.DecodeString(cleaned)
	if err != nil || len(key) == 0 {
		return "", fmt.Errorf("invalid base32 TOTP secret: %w", err)
	}
	return GenerateTOTPRaw(key, now, params)
}

// GenerateTOTPRaw computes an RFC 6238 TOTP code from raw key bytes at now.
func GenerateTOTPRaw(key []byte, now time.Time, params TOTPParams) (string, error) {
	if len(key) == 0 {
		return "", errors.New("empty TOTP key")
	}
	period := params.Period
	if period <= 0 {
		period = 30
	}
	digits := params.Digits
	if digits == 0 {
		digits = 6
	}
	if digits < 6 || digits > 8 {
		return "", fmt.Errorf("invalid TOTP digits %d (expected 6..8)", digits)
	}
	var hashFn func() hash.Hash
	switch strings.ToUpper(strings.TrimSpace(params.Algorithm)) {
	case "", "SHA1", "SHA-1":
		hashFn = sha1.New
	case "SHA256", "SHA-256":
		hashFn = sha256.New
	case "SHA512", "SHA-512":
		hashFn = sha512.New
	default:
		return "", fmt.Errorf("unsupported TOTP algorithm %q", params.Algorithm)
	}

	counter := uint64(now.Unix() / int64(period))
	var buf [8]byte
	binary.BigEndian.PutUint64(buf[:], counter)
	mac := hmac.New(hashFn, key)
	mac.Write(buf[:])
	sum := mac.Sum(nil)
	offset := sum[len(sum)-1] & 0x0f
	code := (uint32(sum[offset]&0x7f) << 24) |
		(uint32(sum[offset+1]) << 16) |
		(uint32(sum[offset+2]) << 8) |
		uint32(sum[offset+3])
	mod := uint32(math.Pow10(digits))
	return fmt.Sprintf("%0*d", digits, code%mod), nil
}
