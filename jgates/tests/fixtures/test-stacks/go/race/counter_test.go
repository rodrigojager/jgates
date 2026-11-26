package racefixture

import "testing"

func incrementConcurrently() {
	var counter int64
	done := make(chan struct{}, 2)
	for i := 0; i < 2; i++ {
		go func() {
			increment(&counter)
			done <- struct{}{}
		}()
	}
	<-done
	<-done
}

func TestCounter(t *testing.T) {
	incrementConcurrently()
}
