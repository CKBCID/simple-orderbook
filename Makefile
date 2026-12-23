.PHONY: build prepare test test-e2e web check clean

CARGO_ARGS ?= --locked

# Keep RISC-V flags and artifact paths in each contract's Makefile.
build prepare:
	@set -e; for file in contracts/*/Makefile; do \
		$(MAKE) -C "$${file%/Makefile}" $@ CARGO_ARGS="$(CARGO_ARGS)"; \
	done

test:
	cargo test $(CARGO_ARGS) -p simple-orderbook-policy

test-e2e: build
	cargo test $(CARGO_ARGS) -p simple-orderbook-tests

web:
	pnpm dev

check: test test-e2e
	pnpm check:web

clean:
	cargo clean
	rm -rf build/release apps/web/dist
