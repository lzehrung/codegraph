import outside
from outside import ctx
from app import App

outside.provide('app', App())
print(ctx.app.start())
