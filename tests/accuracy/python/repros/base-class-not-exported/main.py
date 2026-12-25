import transports


class Pipe(transports.FlowControl, transports.Transport):
    def stop(self):
        # This runs `FlowControl.close`. That class is not in `__all__`, so `Transport.close` opens.
        return self.close()
