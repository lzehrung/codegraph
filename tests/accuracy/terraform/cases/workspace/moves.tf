moved {
  from = aws_security_group.app
  to   = aws_security_group.web # @goto web
}

import {
  to = module.main[0].aws_subnet.first[0] # @goto network=main @goto child_subnet=first
  id = "subnet-1"
}

removed {
  from = aws_instance.old
  lifecycle {
    destroy = false
  }
}
