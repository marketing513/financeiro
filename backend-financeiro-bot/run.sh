#!/bin/bash
cd /opt/financeiro-bot
node bot.js $1 >> /var/log/financeiro-bot.log 2>&1
