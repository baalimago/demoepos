.PHONY: user test run

NODE ?= node

run:
	$(NODE) server/server.mjs

test:
	npm test

# make user                        asks for the username and the password
# make user <username>             asks for the password (Enter invents one)
# make user <username> <password>  no questions
# make user <username> undefined   no questions, invents a password
# Adds the user to auth.json, or gives an existing one a new password.
user:
	@set -- $(filter-out $@,$(MAKECMDGOALS)); \
	if [ -z "$$1" ]; then \
		$(NODE) tools/make-user.mjs; \
	elif [ -z "$$2" ]; then \
		$(NODE) tools/make-user.mjs "$$1"; \
	elif [ "$$2" = "undefined" ]; then \
		$(NODE) tools/make-user.mjs "$$1" --generate; \
	else \
		$(NODE) tools/make-user.mjs "$$1" "$$2"; \
	fi

# Prevent make from treating positional arguments as targets
%:
	@:
