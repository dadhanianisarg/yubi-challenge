.PHONY: run

run:
	docker build -t voiceguard .
	docker run --rm -p 3000:3000 voiceguard
