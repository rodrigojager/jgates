//go:build integration

package racefixture

import "testing"

func TestCounterIntegration(t *testing.T) {
	incrementConcurrently()
}
