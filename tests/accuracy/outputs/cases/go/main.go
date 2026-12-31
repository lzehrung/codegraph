package main

import "example.org/outputs/service"

func Execute(task *service.Task) int { return task.Run(1) }
func CallPackage() int { return service.Free() }
