.PHONY: run deb install-deb install uninstall clean

run:
	@./corner-hud

deb:
	@./packaging/build-deb.sh

install-deb: deb
	@./install.sh --deb

install:
	@./install.sh --user

uninstall:
	@./install.sh --uninstall

clean:
	rm -rf build dist
	find . -name __pycache__ -type d -prune -exec rm -rf {} +
