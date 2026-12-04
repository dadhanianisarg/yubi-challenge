.PHONY: run

HOST_PORT ?= 3000

run:
	docker build -t yubi-challenge .
	docker run --rm yubi-challenge node dist/evaluate.js
	docker run --rm -p $(HOST_PORT):3000 yubi-challenge
