package alligator

import (
	"encoding/hex"
	"errors"
	"slices"
	"testing"
)

type precheckVectors struct {
	MaxSize   int `json:"max_size"`
	MaxBlocks int `json:"max_blocks"`
	Precheck  []struct {
		Name     string `json:"name"`
		Token    string `json:"token"`
		Versions []int  `json:"versions"`
		Error    string `json:"error"`
	} `json:"precheck"`
}

func TestTokenPrecheckVectors(t *testing.T) {
	var v precheckVectors
	readJSON(t, "../spec/vectors/token-precheck.json", &v)
	limits := TokenLimits{MaxSize: v.MaxSize, MaxBlocks: v.MaxBlocks}
	if limits != DefaultTokenLimits {
		t.Fatalf("default limits %+v", DefaultTokenLimits)
	}
	errs := map[string]error{"size": ErrTokenSize, "blocks": ErrTokenBlocks, "version": ErrTokenVersion, "format": ErrTokenFormat}
	for _, c := range v.Precheck {
		token, err := hex.DecodeString(c.Token)
		if err != nil {
			t.Fatal(err)
		}
		got, err := TokenPrecheck(token, limits)
		if c.Error != "" {
			if !errors.Is(err, errs[c.Error]) {
				t.Errorf("%s: expected %s, got %v", c.Name, c.Error, err)
			}
		} else if err != nil || !slices.Equal(got, c.Versions) {
			t.Errorf("%s: %v %v", c.Name, got, err)
		}
	}
}
