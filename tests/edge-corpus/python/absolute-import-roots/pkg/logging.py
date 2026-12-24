import logging  # @goto not_found=logging


def getLogger(name):  # @def packageLogger=getLogger
    return name


def configure():
    return logging.getLogger("example")  # @goto not_found=getLogger @not-ref packageLogger
